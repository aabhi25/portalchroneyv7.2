import { db } from "../db";
import {
  whatsappFlows,
  whatsappFlowSteps,
  whatsappFlowSessions,
  whatsappSettings,
  whatsappLeads,
  businessAccounts,
  type WhatsappFlow,
  type WhatsappFlowStep,
  type WhatsappFlowSession,
} from "@shared/schema";
import { eq, and, desc, sql, asc, ne, gte } from "drizzle-orm";
import OpenAI from "openai";

function normalizePhone(phone: string): string {
  let p = phone.replace(/[\s\-\(\)]/g, '');
  p = p.replace(/^\+91/, '').replace(/^91(?=\d{10}$)/, '').replace(/^0/, '');
  return p;
}

interface FlowStepOptions {
  buttons?: { id: string; title: string }[];
  dropdownItems?: { id: string; title: string }[];
  sections?: { title: string; rows: { id: string; title: string; description?: string }[] }[];
  buttonText?: string;
  inputValidation?: string;
  requiredFields?: string[]; // For text/input type - required fields to extract
  selectedFields?: { fieldKey: string; fieldLabel: string; isRequired: boolean }[]; // All selected fields with required/optional flag
  documentTypes?: { docType: string; label: string; isMandatory: boolean }[]; // For upload type - document types to collect
}

interface NextStepMapping {
  [optionId: string]: string;
}

interface ProcessResult {
  handled: boolean;
  response?: {
    type: "text" | "buttons" | "list";
    text: string;
    buttons?: { id: string; title: string }[];
    sections?: { title: string; rows: { id: string; title: string; description?: string }[] }[];
    buttonText?: string;
  };
  shouldFallbackToAI?: boolean;
  flowCompleted?: boolean;
  collectedData?: Record<string, any>;
  sessionId?: string;
  rejectedDuplicate?: boolean;
  skipLeadCreation?: boolean;
}

export class WhatsappFlowService {
  private readonly DEFAULT_SESSION_TIMEOUT_MINUTES = 30;
  private readonly UPLOAD_DEBOUNCE_MS = 4000;
  private readonly uploadLocks = new Map<string, Promise<any>>();
  private readonly uploadAckSent = new Map<string, number>();
  private readonly pendingUploadCount = new Map<string, number>();
  private readonly uploadDebounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly uploadDebounceResolvers = new Map<string, { resolve: (cancelled: boolean) => void }>();
  private readonly pendingPdfPasswordKeys = new Set<string>();

  private readonly UPDATE_KEYWORDS = ["update", "add document", "add documents", "add doc", "modify", "change"];
  private readonly UPDATE_MENU_STEP = "__update_menu__";
  private readonly UPDATE_ADD_DOCS_STEP = "__update_add_docs__";
  private readonly UPDATE_DETAILS_STEP = "__update_details__";
  private readonly UPDATE_DETAILS_COLLECT_STEP = "__update_details_collect__";

  private readonly CACHE_TTL_MS = 60000;
  private flowCache = new Map<string, { data: WhatsappFlow | null; ts: number }>();
  private stepsCache = new Map<string, { data: WhatsappFlowStep[]; ts: number }>();
  private apiKeyCache = new Map<string, { data: { apiKey: string | null; name: string | null }; ts: number }>();

  private getCached<T>(cache: Map<string, { data: T; ts: number }>, key: string): T | undefined {
    const entry = cache.get(key);
    if (entry && Date.now() - entry.ts < this.CACHE_TTL_MS) {
      return entry.data;
    }
    return undefined;
  }

  invalidateFlowCache(businessAccountId: string): void {
    this.flowCache.delete(businessAccountId);
    this.stepsCache.clear();
  }

  private async getApiKeyForBusiness(businessAccountId: string): Promise<{ apiKey: string | null; name: string | null }> {
    const cached = this.getCached(this.apiKeyCache, businessAccountId);
    if (cached) {
      return cached;
    }
    const [account] = await db
      .select({ openaiApiKey: businessAccounts.openaiApiKey, name: businessAccounts.name })
      .from(businessAccounts)
      .where(eq(businessAccounts.id, businessAccountId))
      .limit(1);
    const result = { apiKey: account?.openaiApiKey || null, name: account?.name || null };
    this.apiKeyCache.set(businessAccountId, { data: result, ts: Date.now() });
    return result;
  }

  private async withUploadLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.uploadLocks.get(lockKey) || Promise.resolve();
    const next = existing.then(fn, fn);
    this.uploadLocks.set(lockKey, next);
    try {
      return await next;
    } finally {
      if (this.uploadLocks.get(lockKey) === next) {
        this.uploadLocks.delete(lockKey);
      }
    }
  }

  private shouldSendAck(lockKey: string): boolean {
    const lastAck = this.uploadAckSent.get(lockKey);
    const now = Date.now();
    if (!lastAck || now - lastAck > 10000) {
      this.uploadAckSent.set(lockKey, now);
      return true;
    }
    return false;
  }

  private cancelUploadDebounce(lockKey: string): void {
    const existing = this.uploadDebounceTimers.get(lockKey);
    if (existing) {
      clearTimeout(existing);
      this.uploadDebounceTimers.delete(lockKey);
    }
    const resolver = this.uploadDebounceResolvers.get(lockKey);
    if (resolver) {
      resolver.resolve(true);
      this.uploadDebounceResolvers.delete(lockKey);
    }
  }

  private async checkDuplicatePhone(
    businessAccountId: string,
    customerPhone: string,
    currentSessionId: string
  ): Promise<{ isDuplicate: boolean; isRecent: boolean; existingLeadId?: string; hoursAgo?: number }> {
    const normalized = normalizePhone(customerPhone);
    if (normalized.length < 10) {
      return { isDuplicate: false, isRecent: false };
    }

    const existingLeads = await db
      .select()
      .from(whatsappLeads)
      .where(
        and(
          eq(whatsappLeads.businessAccountId, businessAccountId),
          ne(whatsappLeads.status, 'message_only')
        )
      )
      .orderBy(desc(whatsappLeads.createdAt))
      .limit(100);

    for (const lead of existingLeads) {
      if (lead.flowSessionId === currentSessionId) continue;
      const ed = (lead.extractedData as Record<string, any>) || {};
      const phonesOnLead = [ed.customer_phone, lead.customerPhone].filter(Boolean);
      const matchFound = phonesOnLead.some(p => normalizePhone(p) === normalized);
      if (!matchFound) continue;

      const hoursAgo = Math.round((Date.now() - new Date(lead.createdAt).getTime()) / (1000 * 60 * 60));
      const isRecent = hoursAgo < 24;
      return { isDuplicate: true, isRecent, existingLeadId: lead.id, hoursAgo };
    }

    return { isDuplicate: false, isRecent: false };
  }

  private waitForMoreUploads(lockKey: string): Promise<boolean> {
    this.cancelUploadDebounce(lockKey);
    return new Promise<boolean>((resolve) => {
      this.uploadDebounceResolvers.set(lockKey, { resolve });
      const timer = setTimeout(() => {
        this.uploadDebounceTimers.delete(lockKey);
        this.uploadDebounceResolvers.delete(lockKey);
        resolve(false);
      }, this.UPLOAD_DEBOUNCE_MS);
      this.uploadDebounceTimers.set(lockKey, timer);
    });
  }

  /**
   * Extract specified fields from user message using AI
   */
  private normalizeFieldName(field: string): string {
    return field.replace(/[.\s,;:!?]+$/, '').trim();
  }

  private findFieldValue(data: Record<string, any>, fieldName: string): any {
    if (data[fieldName] !== undefined) return data[fieldName];
    const normalized = this.normalizeFieldName(fieldName);
    if (normalized !== fieldName && data[normalized] !== undefined) return data[normalized];
    for (const key of Object.keys(data)) {
      if (this.normalizeFieldName(key) === normalized) return data[key];
    }
    return undefined;
  }

  private hasFieldValue(data: Record<string, any>, fieldName: string): boolean {
    const val = this.findFieldValue(data, fieldName);
    return val !== undefined && val !== null && val !== "";
  }

  async extractFieldsWithAI(
    businessAccountId: string,
    message: string,
    requiredFields: string[],
    alreadyCollected: Record<string, any> = {}
  ): Promise<{ extracted: Record<string, any>; missing: string[]; followUp?: string }> {
    const { apiKey, name: businessName } = await this.getApiKeyForBusiness(businessAccountId);
    if (!apiKey) {
      console.warn(`[WhatsApp Flow] OpenAI API key not configured for business ${businessAccountId}`);
      return { extracted: {}, missing: requiredFields };
    }

    const openaiClient = new OpenAI({ apiKey, timeout: 30000 });

    const fieldsToExtract = requiredFields.filter(f => !this.hasFieldValue(alreadyCollected, f));
    
    const formatField = (field: string) => 
      this.normalizeFieldName(field).replace(/_/g, " ").replace(/([A-Z])/g, " $1").toLowerCase().trim();
    
    const collectedList = Object.entries(alreadyCollected)
      .filter(([k, v]) => v !== null && v !== undefined && !k.startsWith('_'))
      .map(([k, v]) => `${formatField(k)}: ${v}`)
      .join(", ");

    const normalizedFieldsToExtract = fieldsToExtract.map(f => this.normalizeFieldName(f));

    const prompt = `You are a friendly assistant for "${businessName || 'our company'}". Extract information from the user's message AND generate a follow-up if needed.

Fields to extract: ${normalizedFieldsToExtract.join(", ")}
Information already collected: ${collectedList || "None yet"}

User message: "${message}"

Return ONLY a valid JSON object with:
1. "extracted": object with field values found (use null for fields not mentioned)
2. "followUp": if any fields are still missing after extraction, write a SHORT friendly response (2-3 sentences max) that acknowledges what the user said and naturally asks for the remaining info. If all fields are found, set to null.

Rules for followUp:
- Be conversational and natural, not robotic
- If they asked a question, answer it briefly then ask for missing info
- If they expressed concern, reassure them briefly
- Don't use bullet points or numbered lists
- Respond in the SAME LANGUAGE the customer used

Example: {"extracted": {"name": "John", "dob": null}, "followUp": "Thanks John! I just need your date of birth to continue."}`;

    try {
      const response = await openaiClient.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
        max_tokens: 500,
      });

      const content = response.choices[0]?.message?.content?.trim() || "{}";
      const cleanJson = content.replace(/```json\n?|\n?```/g, "").trim();
      let parsed: any;
      try {
        parsed = JSON.parse(cleanJson);
      } catch {
        console.warn(`[WhatsApp Flow] AI returned invalid JSON, falling back to static: ${cleanJson.substring(0, 200)}`);
        return { extracted: alreadyCollected, missing: requiredFields.filter(f => !this.hasFieldValue(alreadyCollected, f)) };
      }

      const extractedFields = parsed.extracted || parsed;
      const allExtracted = { ...alreadyCollected };
      for (const [key, value] of Object.entries(extractedFields)) {
        if (value !== null && value !== undefined && value !== "") {
          allExtracted[key] = value;
        }
      }

      const missing = requiredFields.filter(f => !this.hasFieldValue(allExtracted, f));

      console.log(`[WhatsApp Flow] AI Extraction - Extracted: ${JSON.stringify(allExtracted)}, Missing: ${missing.join(", ")}`);

      return { extracted: allExtracted, missing, followUp: parsed.followUp || undefined };
    } catch (error) {
      console.error("[WhatsApp Flow] AI extraction error:", error);
      return { extracted: alreadyCollected, missing: requiredFields.filter(f => !this.hasFieldValue(alreadyCollected, f)) };
    }
  }

  /**
   * Generate a friendly follow-up message asking for missing fields (static fallback)
   */
  generateMissingFieldsPromptStatic(missingFields: string[]): string {
    if (missingFields.length === 0) return "";
    
    const formatField = (field: string) => 
      this.normalizeFieldName(field).replace(/_/g, " ").replace(/([A-Z])/g, " $1").toLowerCase().trim();
    
    const formatted = missingFields.map(formatField);
    
    if (formatted.length === 1) {
      return `Thanks! I still need your ${formatted[0]}. Please share it.`;
    } else if (formatted.length === 2) {
      return `Thanks! I still need your ${formatted[0]} and ${formatted[1]}. Please share them.`;
    } else {
      const lastField = formatted.pop();
      return `Thanks! I still need your ${formatted.join(", ")}, and ${lastField}. Please share them.`;
    }
  }

  /**
   * Generate a contextual AI-powered follow-up that addresses user concerns before asking for missing fields
   */
  async generateContextualFollowUp(
    businessAccountId: string,
    userMessage: string,
    missingFields: string[],
    collectedData: Record<string, any>
  ): Promise<string> {
    if (missingFields.length === 0) return "";

    const { apiKey, name: accountName } = await this.getApiKeyForBusiness(businessAccountId);
    if (!apiKey) {
      return this.generateMissingFieldsPromptStatic(missingFields);
    }

    const openaiClient = new OpenAI({ apiKey, timeout: 30000 });

    // Format field names for display
    const formatField = (field: string) => 
      field.replace(/_/g, " ").replace(/([A-Z])/g, " $1").toLowerCase().trim();
    
    const formattedMissing = missingFields.map(formatField);
    const collectedList = Object.entries(collectedData)
      .filter(([_, v]) => v !== null && v !== undefined)
      .map(([k, v]) => `${formatField(k)}: ${v}`)
      .join(", ");

    const prompt = `You are a friendly business assistant for "${accountName || 'our company'}". 
A customer is providing their details but we still need some information.

Customer's latest message: "${userMessage}"

Information we already have: ${collectedList || "None yet"}
Information we still need: ${formattedMissing.join(", ")}

Generate a SHORT, friendly response (2-3 sentences max) that:
1. Briefly acknowledges or addresses what the customer said (if they asked a question, answer it briefly; if they expressed concern, reassure them)
2. Then naturally asks for the remaining missing information

Important:
- Be conversational and natural, not robotic
- If they asked "what if I don't give", explain briefly why the info is needed (e.g., "We need this to process your request/application")
- Don't just repeat the same request - show you understood what they said
- Keep it brief and friendly
- Don't use bullet points or numbered lists

Respond with just the message text, no quotes or formatting.`;

    try {
      const response = await openaiClient.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.7,
        max_tokens: 200,
      });

      const content = response.choices[0]?.message?.content?.trim();
      if (content) {
        return content;
      }
    } catch (error) {
      console.error("[WhatsApp Flow] Error generating contextual follow-up:", error);
    }

    // Fallback to static response
    return this.generateMissingFieldsPromptStatic(missingFields);
  }

  async detectUploadStepIntent(
    businessAccountId: string,
    userMessage: string,
    documentTypes: { docType: string; label: string; isMandatory: boolean }[],
    collectedDocTypes: string[]
  ): Promise<{ intent: "skip" | "question" | "compliance" | "unrelated"; response: string }> {
    const { apiKey, name: accountName } = await this.getApiKeyForBusiness(businessAccountId);
    if (!apiKey) {
      console.warn(`[WhatsApp Flow] OpenAI API key not configured for business ${businessAccountId}, using fallback intent detection`);
      const missing = documentTypes.filter((d) => !collectedDocTypes.includes(d.docType));
      const missingMandatory = missing.filter((d) => d.isMandatory);
      const missingOptional = missing.filter((d) => !d.isMandatory);
      const fallbackSkip = /(don'?t\s*have|nahi|nhi|skip|can'?t|cant|not\s*available|not\s*have|mere\s*pas\s*nahi|nahi\s*hai|none|^na$|^no$)/i;
      const isSkip = fallbackSkip.test(userMessage.trim());
      if (isSkip) {
        if (missingMandatory.length > 0) {
          const labels = missingMandatory.map((d) => d.label).join(", ");
          return { intent: "skip", response: `I understand, but the following documents are required and cannot be skipped: ${labels}. Please upload them to continue.` };
        }
        if (missingOptional.length > 0) {
          const labels = missingOptional.map((d) => d.label).join(", ");
          return { intent: "skip", response: `No problem, skipping the optional documents (${labels}).` };
        }
        return { intent: "skip", response: "All documents have been received. Thank you!" };
      }
      return { intent: "unrelated", response: "Please upload the required documents to continue." };
    }

    const openaiClient = new OpenAI({ apiKey, timeout: 30000 });

    const collected = documentTypes.filter((d) => collectedDocTypes.includes(d.docType));
    const missing = documentTypes.filter((d) => !collectedDocTypes.includes(d.docType));
    const missingMandatory = missing.filter((d) => d.isMandatory);
    const missingOptional = missing.filter((d) => !d.isMandatory);

    const prompt = `You are an intelligent assistant for "${accountName || 'our company'}". A customer is in the middle of uploading documents via WhatsApp. Analyze their text message and determine their intent.

CONTEXT:
- Documents expected: ${documentTypes.map((d) => `${d.label} (${d.isMandatory ? "mandatory" : "optional"})`).join(", ")}
- Already uploaded: ${collected.length > 0 ? collected.map((d) => d.label).join(", ") : "None"}
- Still missing: ${missing.length > 0 ? missing.map((d) => `${d.label} (${d.isMandatory ? "mandatory" : "optional"})`).join(", ") : "None"}
${missingMandatory.length > 0 ? `- Mandatory documents still needed: ${missingMandatory.map((d) => d.label).join(", ")}` : ""}
${missingOptional.length > 0 ? `- Optional documents still needed: ${missingOptional.map((d) => d.label).join(", ")}` : ""}

CUSTOMER MESSAGE: "${userMessage}"

Classify the intent as one of:
- "skip": Customer wants to skip, refuses, says they don't have the document(s), wants to do it later, or indicates inability/unwillingness to upload (in any language including Hindi/Hinglish)
- "question": Customer is asking a question about the documents, process, or requirements
- "compliance": Customer says they will upload or are working on it (e.g., "hold on", "sending now", "ek minute")
- "unrelated": Message is unrelated to the document upload process

Also generate a SHORT, friendly response (1-2 sentences) appropriate for the intent:
- For "skip" with mandatory docs remaining: Empathetically acknowledge but explain which documents are mandatory and required to proceed.
- For "skip" with only optional docs remaining: Acknowledge and confirm you'll skip the optional documents.
- For "skip" with no docs remaining: Acknowledge and confirm all documents are received.
- For "question": Answer their question helpfully based on the context.
- For "compliance": Encouragingly acknowledge and wait for the upload.
- For "unrelated": Gently redirect them to upload the remaining documents.

IMPORTANT: Respond in the SAME LANGUAGE the customer used (English, Hindi, Hinglish, etc.)

Return ONLY a valid JSON object:
{"intent": "skip|question|compliance|unrelated", "response": "your response text"}`;

    try {
      const response = await openaiClient.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
        max_tokens: 300,
      });

      const content = response.choices[0]?.message?.content?.trim() || "{}";
      const cleanJson = content.replace(/```json\n?|\n?```/g, "").trim();
      const parsed = JSON.parse(cleanJson);

      const validIntents = ["skip", "question", "compliance", "unrelated"];
      if (!validIntents.includes(parsed.intent)) {
        parsed.intent = "unrelated";
      }

      console.log(`[WhatsApp Flow] AI Intent Detection - Intent: ${parsed.intent}, Response: "${parsed.response}"`);
      return { intent: parsed.intent, response: parsed.response || "Please upload the required documents to continue." };
    } catch (error) {
      console.error("[WhatsApp Flow] AI intent detection error:", error);
      const missing = documentTypes.filter((d) => !collectedDocTypes.includes(d.docType));
      const missingMandatory = missing.filter((d) => d.isMandatory);
      const missingOptional = missing.filter((d) => !d.isMandatory);
      const fallbackSkip = /(don'?t\s*have|nahi|nhi|skip|can'?t|cant|not\s*available|not\s*have|mere\s*pas\s*nahi|nahi\s*hai|none|^na$|^no$)/i;
      const isSkip = fallbackSkip.test(userMessage.trim());
      if (isSkip) {
        if (missingMandatory.length > 0) {
          const labels = missingMandatory.map((d) => d.label).join(", ");
          return { intent: "skip", response: `I understand, but the following documents are required and cannot be skipped: ${labels}. Please upload them to continue.` };
        }
        if (missingOptional.length > 0) {
          const labels = missingOptional.map((d) => d.label).join(", ");
          return { intent: "skip", response: `No problem, skipping the optional documents (${labels}).` };
        }
        return { intent: "skip", response: "All documents have been received. Thank you!" };
      }
      return { intent: "unrelated", response: "Please upload the required documents to continue." };
    }
  }

  private fallbackExtractValue(message: string, validationType: string): string | null {
    const trimmed = message.trim();
    switch (validationType) {
      case "number":
      case "percentage": {
        const match = trimmed.match(/(\d+(?:\.\d+)?)/);
        return match ? match[1] : null;
      }
      case "email": {
        const match = trimmed.match(/[^\s@]+@[^\s@]+\.[^\s@]+/);
        return match ? match[0] : null;
      }
      case "phone": {
        const match = trimmed.match(/[\d\+][\d\s\-\(\)]{6,}/);
        return match ? match[0].replace(/[\s\-\(\)]/g, "") : null;
      }
      case "url": {
        const match = trimmed.match(/https?:\/\/[^\s]+/i) || trimmed.match(/www\.[^\s]+/i);
        return match ? match[0] : null;
      }
      default:
        return null;
    }
  }

  private staticValidateInput(value: string, validationType: string): { valid: boolean; message: string } {
    const trimmed = value.trim();
    switch (validationType) {
      case "number": {
        const num = trimmed.replace(/[,%]/g, "");
        if (!/^-?\d+(\.\d+)?$/.test(num)) {
          return { valid: false, message: "Please enter a valid number." };
        }
        return { valid: true, message: "" };
      }
      case "percentage": {
        const pct = trimmed.replace(/[%]/g, "").trim();
        const n = parseFloat(pct);
        if (isNaN(n) || n < 0 || n > 100) {
          return { valid: false, message: "Please enter a valid percentage between 0 and 100." };
        }
        return { valid: true, message: "" };
      }
      case "email": {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
          return { valid: false, message: "Please enter a valid email address (e.g., name@example.com)." };
        }
        return { valid: true, message: "" };
      }
      case "phone": {
        const digits = trimmed.replace(/[\s\-\(\)\+]/g, "");
        if (!/^\d{7,15}$/.test(digits)) {
          return { valid: false, message: "Please enter a valid phone number." };
        }
        return { valid: true, message: "" };
      }
      case "url": {
        if (!/^https?:\/\/.+\..+/.test(trimmed) && !/^www\..+\..+/.test(trimmed)) {
          return { valid: false, message: "Please enter a valid URL (e.g., https://example.com)." };
        }
        return { valid: true, message: "" };
      }
      case "date": {
        if (!/\d/.test(trimmed) || trimmed.length < 4) {
          return { valid: false, message: "Please enter a valid date (e.g., 15/01/2000 or Jan 15 2000)." };
        }
        return { valid: true, message: "" };
      }
      default:
        return { valid: true, message: "" };
    }
  }

  async detectTextStepIntent(
    businessAccountId: string,
    userMessage: string,
    stepPrompt: string,
    saveToField: string | null,
    inputValidation: string | null
  ): Promise<{ intent: "answer" | "question" | "invalid"; response: string; cleanValue?: string }> {
    const { apiKey, name: accountName } = await this.getApiKeyForBusiness(businessAccountId);
    if (!apiKey) {
      return { intent: "answer", response: "" };
    }

    const openaiClient = new OpenAI({ apiKey, timeout: 30000 });

    const fieldLabel = saveToField
      ? saveToField.replace(/_/g, " ").replace(/([A-Z])/g, " $1").toLowerCase().trim()
      : "information";

    let validationHint = "";
    if (inputValidation) {
      const validationMap: Record<string, string> = {
        number: "a numeric value (digits only)",
        email: "a valid email address",
        phone: "a phone number",
        date: "a date",
        url: "a valid URL",
        percentage: "a percentage (0-100)",
      };
      validationHint = validationMap[inputValidation] || inputValidation;
    }

    const prompt = `You are an intelligent assistant for "${accountName || 'our company'}". A customer is in a WhatsApp conversation flow and was asked a question. Analyze if their reply is a valid answer or something else.

STEP QUESTION ASKED: "${stepPrompt}"
EXPECTED ANSWER: ${fieldLabel}${validationHint ? ` (should be ${validationHint})` : ""}

CUSTOMER REPLY: "${userMessage}"

Classify the intent as one of:
- "answer": The reply is a genuine attempt to answer the question (even if oddly phrased, abbreviated, or in another language). Numbers, names, dates, or short factual replies count as answers.
- "question": The reply is a question, concern, complaint, or off-topic remark that does NOT answer what was asked. Examples: "why do you need this?", "what is this for?", "who are you?", greetings like "hello", random chatter, or asking about pricing/services/company info.
- "invalid": The reply looks like an answer attempt but the format is clearly wrong (e.g., text when a number was expected, gibberish, or nonsensical).

For "answer" intent, also extract the CLEAN VALUE — the precise data point the question is asking for, stripped of conversational filler. Look at the step question and field name to understand what value to extract.
Examples:
- Question: "What is your graduation percentage?" Reply: "its 99 percent" → cleanValue: "99"
- Question: "What is your email?" Reply: "my email is john@mail.com" → cleanValue: "john@mail.com"
- Question: "What is your name?" Reply: "I am Rahul Kumar" → cleanValue: "Rahul Kumar"
- Question: "Which course?" Reply: "btech" → cleanValue: "btech"
- Question: "Your date of birth?" Reply: "15 jan 2000" → cleanValue: "15/01/2000"

For "question" and "invalid" intents, generate a SHORT response (1-2 sentences):
- For "question": Provide a brief helpful answer if possible, then gently redirect them to answer the original question.
- For "invalid": Politely explain the expected format and re-ask.

IMPORTANT: Respond in the SAME LANGUAGE the customer used.

Return ONLY a valid JSON object:
{"intent": "answer|question|invalid", "response": "your response text (empty for answer)", "cleanValue": "extracted value (only for answer intent)"}`;

    try {
      const response = await openaiClient.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
        max_tokens: 300,
      });

      const content = response.choices[0]?.message?.content?.trim() || "{}";
      const cleanJson = content.replace(/```json\n?|\n?```/g, "").trim();
      const parsed = JSON.parse(cleanJson);

      const validIntents = ["answer", "question", "invalid"];
      if (!validIntents.includes(parsed.intent)) {
        parsed.intent = "answer";
      }

      console.log(`[WhatsApp Flow] Text Step Intent - Intent: ${parsed.intent}, CleanValue: "${parsed.cleanValue || ''}", Response: "${parsed.response || ''}"`);
      return { intent: parsed.intent, response: parsed.response || "", cleanValue: parsed.cleanValue || undefined };
    } catch (error) {
      console.error("[WhatsApp Flow] Text step intent detection error:", error);
      return { intent: "answer", response: "" };
    }
  }

  async getActiveFlow(businessAccountId: string): Promise<WhatsappFlow | null> {
    const cached = this.getCached(this.flowCache, businessAccountId);
    if (cached !== undefined) {
      return cached;
    }
    const [flow] = await db
      .select()
      .from(whatsappFlows)
      .where(
        and(
          eq(whatsappFlows.businessAccountId, businessAccountId),
          eq(whatsappFlows.isActive, "true")
        )
      )
      .limit(1);
    const result = flow || null;
    this.flowCache.set(businessAccountId, { data: result, ts: Date.now() });
    return result;
  }
  
  async getFlowById(flowId: string): Promise<WhatsappFlow | null> {
    const [flow] = await db
      .select()
      .from(whatsappFlows)
      .where(eq(whatsappFlows.id, flowId))
      .limit(1);
    return flow || null;
  }

  async getFlowSteps(flowId: string): Promise<WhatsappFlowStep[]> {
    const cached = this.getCached(this.stepsCache, flowId);
    if (cached !== undefined) {
      return cached;
    }
    const steps = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.flowId, flowId))
      .orderBy(asc(whatsappFlowSteps.stepOrder));
    
    const needsNormalization = steps.some(s => s.stepKey.startsWith('step_'));
    
    if (needsNormalization) {
      await this.normalizeStepKeys(flowId, steps);
      const normalized = await db
        .select()
        .from(whatsappFlowSteps)
        .where(eq(whatsappFlowSteps.flowId, flowId))
        .orderBy(asc(whatsappFlowSteps.stepOrder));
      this.stepsCache.set(flowId, { data: normalized, ts: Date.now() });
      return normalized;
    }
    
    this.stepsCache.set(flowId, { data: steps, ts: Date.now() });
    return steps;
  }
  
  private async normalizeStepKeys(flowId: string, steps: WhatsappFlowStep[]): Promise<void> {
    console.log(`[WhatsApp Flow] Normalizing legacy step keys for flow ${flowId}`);
    
    // Build mapping from old keys to new keys
    const keyMapping: Record<string, string> = {};
    for (let i = 0; i < steps.length; i++) {
      const oldKey = steps[i].stepKey;
      const newKey = String(i + 1);
      if (oldKey !== newKey) {
        keyMapping[oldKey] = newKey;
      }
    }
    
    // Update all step keys
    for (let i = 0; i < steps.length; i++) {
      const newKey = String(i + 1);
      await db
        .update(whatsappFlowSteps)
        .set({ stepKey: newKey })
        .where(eq(whatsappFlowSteps.id, steps[i].id));
    }
    
    // Update all Go-to references
    if (Object.keys(keyMapping).length > 0) {
      await this.updateGoToReferences(flowId, keyMapping);
      
      // Update currentStepKey in active sessions for this flow
      const activeSessions = await db
        .select()
        .from(whatsappFlowSessions)
        .where(
          and(
            eq(whatsappFlowSessions.flowId, flowId),
            eq(whatsappFlowSessions.status, "active")
          )
        );
      
      for (const session of activeSessions) {
        if (session.currentStepKey && keyMapping[session.currentStepKey]) {
          await db
            .update(whatsappFlowSessions)
            .set({ currentStepKey: keyMapping[session.currentStepKey] })
            .where(eq(whatsappFlowSessions.id, session.id));
          console.log(`[WhatsApp Flow] Updated session ${session.id} currentStepKey: ${session.currentStepKey} -> ${keyMapping[session.currentStepKey]}`);
        }
      }
    }
    
    console.log(`[WhatsApp Flow] Normalized ${steps.length} steps to numeric keys`);
  }

  async getStepByKey(flowId: string, stepKey: string): Promise<WhatsappFlowStep | null> {
    const [step] = await db
      .select()
      .from(whatsappFlowSteps)
      .where(
        and(
          eq(whatsappFlowSteps.flowId, flowId),
          eq(whatsappFlowSteps.stepKey, stepKey)
        )
      )
      .limit(1);
    return step || null;
  }

  async findCompletedLeadForSender(
    businessAccountId: string,
    senderPhone: string
  ): Promise<{ lead: any; session: WhatsappFlowSession | null } | null> {
    const normalizedSender = normalizePhone(senderPhone);
    const completedSessions = await db
      .select()
      .from(whatsappFlowSessions)
      .where(
        and(
          eq(whatsappFlowSessions.businessAccountId, businessAccountId),
          eq(whatsappFlowSessions.status, "completed")
        )
      )
      .orderBy(desc(whatsappFlowSessions.createdAt))
      .limit(20);

    const matchedSession = completedSessions.find(s => normalizePhone(s.senderPhone) === normalizedSender);

    if (matchedSession) {
      const leads = await db
        .select()
        .from(whatsappLeads)
        .where(
          and(
            eq(whatsappLeads.businessAccountId, businessAccountId),
            eq(whatsappLeads.flowSessionId, matchedSession.id)
          )
        )
        .orderBy(desc(whatsappLeads.createdAt))
        .limit(5);

      const qualifiedLead = leads.find(l => l.status !== 'message_only') || leads[0];
      if (qualifiedLead) {
        return { lead: qualifiedLead, session: matchedSession };
      }
    }

    const recentLeads = await db
      .select()
      .from(whatsappLeads)
      .where(
        and(
          eq(whatsappLeads.businessAccountId, businessAccountId),
          ne(whatsappLeads.status, 'message_only')
        )
      )
      .orderBy(desc(whatsappLeads.createdAt))
      .limit(20);

    const matchedLead = recentLeads.find(l => normalizePhone(l.senderPhone) === normalizedSender);
    if (matchedLead) {
      return { lead: matchedLead, session: matchedSession || null };
    }

    return null;
  }

  private isUpdateKeyword(message: string): boolean {
    const normalized = message.trim().toLowerCase();
    return this.UPDATE_KEYWORDS.some(kw => normalized === kw);
  }

  private isUpdateFlowStep(stepKey: string): boolean {
    return stepKey.startsWith("__update_");
  }

  private getExistingDocsDescription(collectedData: Record<string, any>): string {
    const docs = collectedData._collectedDocuments || {};
    const docKeys = Object.keys(docs);
    if (docKeys.length === 0) return "No documents on file.";
    const labels = docKeys.map(key => {
      const doc = docs[key];
      return doc.label || key.replace(/_/g, " ");
    });
    return labels.join(", ");
  }

  private async parseUpdateDetailsWithAI(
    businessAccountId: string,
    input: string
  ): Promise<Record<string, string>> {
    const { apiKey } = await this.getApiKeyForBusiness(businessAccountId);
    if (!apiKey) {
      console.warn(`[WhatsApp Flow] No API key for AI update parsing, falling back to regex`);
      return this.parseUpdateDetailsFallback(input);
    }

    const openaiClient = new OpenAI({ apiKey, timeout: 15000 });

    const prompt = `Extract the fields the user wants to update from their message. 
The user is updating their application details. They may use any format — "Name Rohit", "Name: Rohit", "my name is Rohit", "change address to 123 Main St", etc.

Possible fields to extract:
- name (person's name)
- phone (phone/mobile number)
- email (email address)
- address (residential/current address)

User message: "${input}"

Return ONLY a valid JSON object with the fields found. Use null for fields not mentioned.
Example: {"name": "Rohit", "phone": null, "email": null, "address": null}
Example: {"name": null, "phone": "9876543210", "email": null, "address": "123 Main Street, Delhi"}`;

    const allowedFields = new Set(["name", "phone", "email", "address"]);

    try {
      const response = await openaiClient.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.1,
        max_tokens: 200,
      });

      const content = response.choices[0]?.message?.content?.trim() || "{}";
      const cleanJson = content.replace(/```json\n?|\n?```/g, "").trim();

      let parsed: any;
      try {
        parsed = JSON.parse(cleanJson);
      } catch {
        console.warn(`[WhatsApp Flow] AI update parsing returned invalid JSON: ${cleanJson.substring(0, 200)}`);
        return this.parseUpdateDetailsFallback(input);
      }

      const fields = parsed.extracted || parsed;

      const updates: Record<string, string> = {};
      for (const [key, value] of Object.entries(fields)) {
        const normalizedKey = key.toLowerCase().trim();
        if (allowedFields.has(normalizedKey) && value !== null && value !== undefined && value !== "") {
          updates[normalizedKey] = String(value);
        }
      }

      console.log(`[WhatsApp Flow] AI parsed update details: ${JSON.stringify(updates)}`);
      if (Object.keys(updates).length === 0) {
        return this.parseUpdateDetailsFallback(input);
      }
      return updates;
    } catch (error) {
      console.error("[WhatsApp Flow] AI update parsing error, falling back to regex:", error);
      return this.parseUpdateDetailsFallback(input);
    }
  }

  private parseUpdateDetailsFallback(input: string): Record<string, string> {
    const updates: Record<string, string> = {};
    const lines = input.split(/\n/).map(l => l.trim()).filter(Boolean);

    const fieldPatterns: Array<{ pattern: RegExp; field: string }> = [
      { pattern: /^(?:name|naam)\s*[:\-=\s]\s*(.+)/i, field: "name" },
      { pattern: /^(?:phone|mobile|mob|contact number|phone number|ph)\s*[:\-=\s]\s*(.+)/i, field: "phone" },
      { pattern: /^(?:email|e-mail|mail)\s*[:\-=\s]\s*(.+)/i, field: "email" },
      { pattern: /^(?:address|addr|current address|home address)\s*[:\-=\s]\s*(.+)/i, field: "address" },
    ];

    for (const line of lines) {
      for (const { pattern, field } of fieldPatterns) {
        const match = line.match(pattern);
        if (match && match[1]?.trim()) {
          updates[field] = match[1].trim();
          break;
        }
      }
    }

    if (Object.keys(updates).length === 0 && lines.length === 1) {
      const singleLine = lines[0];
      if (singleLine.includes("@") && singleLine.includes(".")) {
        updates.email = singleLine;
      } else if (/^\d[\d\s\-\(\)]{8,}$/.test(singleLine.replace(/\s/g, ''))) {
        updates.phone = singleLine;
      }
    }

    return updates;
  }

  private getLeadDetailsDescription(lead: any): string {
    const fields: string[] = [];
    if (lead.customerName) fields.push(`Name: ${lead.customerName}`);
    if (lead.customerPhone) fields.push(`Phone: ${lead.customerPhone}`);
    if (lead.customerEmail) fields.push(`Email: ${lead.customerEmail}`);
    if (lead.address) fields.push(`Address: ${lead.address}`);
    if (lead.loanAmount) fields.push(`Loan Amount: ₹${lead.loanAmount}`);
    if (lead.loanType) fields.push(`Loan Type: ${lead.loanType}`);
    const extracted = (lead.extractedData as Record<string, any>) || {};
    for (const [key, value] of Object.entries(extracted)) {
      if (key.startsWith('_')) continue;
      if (value && typeof value === 'string' && !fields.some(f => f.includes(value))) {
        const label = key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
        fields.push(`${label}: ${value}`);
      }
    }
    return fields.length > 0 ? fields.join("\n") : "No details on file.";
  }

  async startUpdateSession(
    businessAccountId: string,
    flowId: string,
    senderPhone: string,
    startStepKey: string,
    existingLeadId: string,
    existingCollectedData?: Record<string, any>,
    sessionTimeoutMinutes?: number
  ): Promise<WhatsappFlowSession> {
    await db
      .update(whatsappFlowSessions)
      .set({ status: "abandoned" })
      .where(
        and(
          eq(whatsappFlowSessions.businessAccountId, businessAccountId),
          eq(whatsappFlowSessions.senderPhone, senderPhone),
          eq(whatsappFlowSessions.status, "active")
        )
      );

    let timeoutMinutes = sessionTimeoutMinutes;
    if (!timeoutMinutes) {
      const flow = await this.getFlowById(flowId);
      timeoutMinutes = flow?.sessionTimeout || this.DEFAULT_SESSION_TIMEOUT_MINUTES;
    }

    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + timeoutMinutes);

    const collectedData: Record<string, any> = {
      ...existingCollectedData,
      _updateExistingLeadId: existingLeadId,
      _updateMode: true,
    };

    const [session] = await db
      .insert(whatsappFlowSessions)
      .values({
        businessAccountId,
        flowId,
        senderPhone,
        currentStepKey: startStepKey,
        status: "active",
        collectedData,
        lastMessageAt: new Date(),
        expiresAt,
      })
      .returning();

    console.log(`[WhatsApp Flow] Started UPDATE session for ${senderPhone}, linked to lead ${existingLeadId}, step: ${startStepKey}`);
    return session;
  }

  private async handleUpdateMenu(
    businessAccountId: string,
    senderPhone: string,
    message: string,
    session: WhatsappFlowSession,
    activeFlow: WhatsappFlow
  ): Promise<ProcessResult> {
    const normalizedMessage = message.trim().toLowerCase();
    const collectedData = (session.collectedData as Record<string, any>) || {};
    const existingLeadId = collectedData._updateExistingLeadId;

    if (session.currentStepKey === this.UPDATE_MENU_STEP) {
      if (normalizedMessage === "add_docs" || normalizedMessage === "add documents") {
        const steps = await this.getFlowSteps(activeFlow.id);
        const uploadStep = steps.find(s => s.type === "upload");
        if (!uploadStep) {
          return {
            handled: true,
            response: { type: "text", text: "No document upload step is configured. Please contact support." },
            sessionId: session.id,
          };
        }

        const existingLead = await this.getLeadById(existingLeadId);
        const existingExtracted = (existingLead?.extractedData as Record<string, any>) || {};
        const existingDocs = existingExtracted._documents || existingExtracted._collectedDocuments || {};

        collectedData._collectedDocuments = { ...existingDocs };
        await this.advanceSession(session.id, this.UPDATE_ADD_DOCS_STEP, collectedData);

        const docLabels = Object.keys(existingDocs).map(key => {
          const doc = existingDocs[key];
          return doc?.label || key.replace(/_/g, " ");
        });
        const onFileText = docLabels.length > 0
          ? `We already have: ${docLabels.join(", ")}.`
          : "No documents on file yet.";

        const options = uploadStep.options as FlowStepOptions | null;
        const documentTypes = options?.documentTypes || [];
        const missingDocs = documentTypes.filter((d: any) => !Object.keys(existingDocs).includes(d.docType));
        const missingText = missingDocs.length > 0
          ? `\nStill needed: ${missingDocs.map((d: any) => d.label).join(", ")}.`
          : "\nAll required documents are already on file. You can still replace any document by uploading a new one.";

        return {
          handled: true,
          response: {
            type: "text",
            text: `${onFileText}${missingText}\n\nPlease upload the document(s) you'd like to add or replace. Type "done" when finished.`,
          },
          sessionId: session.id,
        };
      }

      if (normalizedMessage === "update_details" || normalizedMessage === "update details") {
        const existingLead = await this.getLeadById(existingLeadId);
        if (!existingLead) {
          return {
            handled: true,
            response: { type: "text", text: "Could not find your application. Please start a new one." },
            sessionId: session.id,
          };
        }

        await this.advanceSession(session.id, this.UPDATE_DETAILS_COLLECT_STEP, collectedData);

        return {
          handled: true,
          response: {
            type: "text",
            text: `Please type the details you want to update.\n\nFor example:\nName: John Smith\nAddress: 123 Main Street\nPhone: 9876543210\nEmail: john@example.com\n\nYou can update one or more fields at a time. Type "done" when finished.`,
          },
          sessionId: session.id,
        };
      }

      if (normalizedMessage === "start_new" || normalizedMessage === "start new") {
        const [cooldownSettings] = await db
          .select({ newApplicationCooldownDays: whatsappSettings.newApplicationCooldownDays })
          .from(whatsappSettings)
          .where(eq(whatsappSettings.businessAccountId, businessAccountId))
          .limit(1);
        const cooldownDays = cooldownSettings?.newApplicationCooldownDays ?? 7;

        if (cooldownDays > 0) {
          let leadCreatedAt: Date | null = null;

          const existingLeadId = collectedData._updateExistingLeadId;
          if (existingLeadId) {
            const [existingLead] = await db
              .select({ createdAt: whatsappLeads.createdAt })
              .from(whatsappLeads)
              .where(eq(whatsappLeads.id, existingLeadId))
              .limit(1);
            if (existingLead) leadCreatedAt = existingLead.createdAt;
          }

          if (!leadCreatedAt) {
            const customerPhone = collectedData.customer_phone;
            if (customerPhone) {
              const dupResult = await this.checkDuplicatePhone(businessAccountId, customerPhone, session.id);
              if (dupResult.isDuplicate && dupResult.existingLeadId) {
                const [dupLead] = await db
                  .select({ createdAt: whatsappLeads.createdAt })
                  .from(whatsappLeads)
                  .where(eq(whatsappLeads.id, dupResult.existingLeadId))
                  .limit(1);
                if (dupLead) leadCreatedAt = dupLead.createdAt;
              }
            }
          }

          if (leadCreatedAt) {
            const daysSinceCreation = (Date.now() - new Date(leadCreatedAt).getTime()) / (1000 * 60 * 60 * 24);
            if (daysSinceCreation < cooldownDays) {
              const daysRemaining = Math.ceil(cooldownDays - daysSinceCreation);
              return {
                handled: true,
                response: {
                  type: "text",
                  text: `You cannot start a new application for this number yet. Please wait ${daysRemaining} more day${daysRemaining !== 1 ? 's' : ''}, or use Add Documents / Update Details to modify your existing application.`,
                },
                sessionId: session.id,
              };
            }
          }
        }

        await this.expireSession(session.id);
        const steps = await this.getFlowSteps(activeFlow.id);
        const startStep = this.getFirstActiveStep(steps);
        if (!startStep) {
          return { handled: false, shouldFallbackToAI: true };
        }
        const flowTimeout = activeFlow.sessionTimeout || this.DEFAULT_SESSION_TIMEOUT_MINUTES;
        const newSession = await this.startSession(
          businessAccountId,
          activeFlow.id,
          senderPhone,
          startStep.stepKey,
          flowTimeout
        );
        return {
          handled: true,
          response: this.buildStepResponse(startStep),
          sessionId: newSession.id,
        };
      }

      return {
        handled: true,
        response: {
          type: "buttons",
          text: "Please select one of the options below:",
          buttons: [
            { id: "add_docs", title: "Add Documents" },
            { id: "update_details", title: "Update Details" },
            { id: "start_new", title: "Start New" },
          ],
        },
        sessionId: session.id,
      };
    }

    if (session.currentStepKey === this.UPDATE_ADD_DOCS_STEP) {
      if (normalizedMessage === "done" || normalizedMessage === "finished" || normalizedMessage === "complete") {
        const docs = collectedData._collectedDocuments || {};
        await this.completeSession(session.id, collectedData);

        return {
          handled: true,
          flowCompleted: true,
          collectedData,
          response: {
            type: "text",
            text: `Your documents have been updated successfully. Thank you!`,
          },
          sessionId: session.id,
        };
      }

      return {
        handled: true,
        response: {
          type: "text",
          text: "Please upload the document(s) you'd like to add, or type \"done\" when finished.",
        },
        sessionId: session.id,
      };
    }

    if (session.currentStepKey === this.UPDATE_DETAILS_STEP || session.currentStepKey === this.UPDATE_DETAILS_COLLECT_STEP) {
      if (normalizedMessage === "done" || normalizedMessage === "finished" || normalizedMessage === "update_done") {
        await this.completeSession(session.id, collectedData);
        return {
          handled: true,
          flowCompleted: true,
          collectedData,
          response: { type: "text", text: "Your details have been updated. Thank you!" },
          sessionId: session.id,
        };
      }

      const userInput = message.trim();
      if (!userInput) {
        return {
          handled: true,
          response: { type: "text", text: "Please type the details you want to update. For example:\nName: John Smith\nAddress: 123 Main Street" },
          sessionId: session.id,
        };
      }

      const updates = await this.parseUpdateDetailsWithAI(businessAccountId, userInput);
      if (Object.keys(updates).length === 0) {
        return {
          handled: true,
          response: {
            type: "text",
            text: `I couldn't identify which field to update. Please use a format like:\nName: John Smith\nAddress: 123 Main Street\nPhone: 9876543210\nEmail: john@example.com`,
          },
          sessionId: session.id,
        };
      }

      const updateSet: Record<string, any> = { updatedAt: new Date() };
      const updatedFields: string[] = [];
      const extracted = collectedData._extractedData || {};

      for (const [field, value] of Object.entries(updates)) {
        if (field === "name") {
          updateSet.customerName = value;
          extracted.customer_name = value;
          updatedFields.push(`Name: ${value}`);
        } else if (field === "phone") {
          const rawPhone = (value as string).replace(/[\s\-\(\)\+]/g, '');
          const digitsOnly = rawPhone.replace(/\D/g, '');
          const [phoneLenRow] = await db
            .select({ phoneNumberLength: whatsappSettings.phoneNumberLength })
            .from(whatsappSettings)
            .where(eq(whatsappSettings.businessAccountId, businessAccountId))
            .limit(1);
          const expectedLen = phoneLenRow?.phoneNumberLength ?? 10;
          let cleanPhone = digitsOnly;
          if (expectedLen === 10 && digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
            cleanPhone = digitsOnly.slice(2);
          } else if (expectedLen === 10 && digitsOnly.length === 11 && digitsOnly.startsWith('0')) {
            cleanPhone = digitsOnly.slice(1);
          }
          if (cleanPhone.length !== expectedLen) {
            return {
              handled: true,
              response: {
                type: "text",
                text: `Please enter a valid ${expectedLen}-digit mobile number.`,
              },
              sessionId: session.id,
            };
          }
          updateSet.customerPhone = cleanPhone;
          extracted.customer_phone = cleanPhone;
          updatedFields.push(`Phone: ${cleanPhone}`);
        } else if (field === "email") {
          updateSet.customerEmail = value;
          extracted.customer_email = value;
          updatedFields.push(`Email: ${value}`);
        } else if (field === "address") {
          updateSet.address = value;
          extracted.address = value;
          updatedFields.push(`Address: ${value}`);
        }
      }

      collectedData._extractedData = extracted;

      if (existingLeadId && updatedFields.length > 0) {
        await db
          .update(whatsappLeads)
          .set(updateSet)
          .where(eq(whatsappLeads.id, existingLeadId));

        const existingLead = await this.getLeadById(existingLeadId);
        if (existingLead) {
          const existingExtracted = (existingLead.extractedData as Record<string, any>) || {};
          const mergedExtracted = { ...existingExtracted, ...extracted };
          await db
            .update(whatsappLeads)
            .set({ extractedData: mergedExtracted })
            .where(eq(whatsappLeads.id, existingLeadId));
        }

        console.log(`[WhatsApp Flow] Updated lead ${existingLeadId} fields: ${updatedFields.join(", ")}`);
      }

      await this.advanceSession(session.id, this.UPDATE_DETAILS_COLLECT_STEP, collectedData);

      return {
        handled: true,
        response: {
          type: "text",
          text: `Updated successfully:\n${updatedFields.join("\n")}\n\nYou can update more details or type "done" to finish.`,
        },
        sessionId: session.id,
      };
    }

    return { handled: false, shouldFallbackToAI: true };
  }

  private async getLeadById(leadId: string): Promise<any | null> {
    if (!leadId) return null;
    const [lead] = await db
      .select()
      .from(whatsappLeads)
      .where(eq(whatsappLeads.id, leadId))
      .limit(1);
    return lead || null;
  }

  async getActiveSession(
    businessAccountId: string,
    senderPhone: string
  ): Promise<WhatsappFlowSession | null> {
    const [session] = await db
      .select()
      .from(whatsappFlowSessions)
      .where(
        and(
          eq(whatsappFlowSessions.businessAccountId, businessAccountId),
          eq(whatsappFlowSessions.senderPhone, senderPhone),
          eq(whatsappFlowSessions.status, "active")
        )
      )
      .orderBy(desc(whatsappFlowSessions.createdAt))
      .limit(1);

    if (!session) return null;

    if (session.expiresAt && new Date(session.expiresAt) < new Date()) {
      console.log(`[WhatsApp Flow] Session ${session.id} has expired (expiresAt: ${session.expiresAt})`);
      await this.expireSession(session.id);
      return null;
    }
    
    // Also check session timeout based on lastMessageAt
    const lastMessageTime = new Date(session.lastMessageAt);
    const now = new Date();
    const minutesSinceLastMessage = (now.getTime() - lastMessageTime.getTime()) / (1000 * 60);
    
    // Get the flow's session timeout setting
    const flow = await this.getActiveFlow(businessAccountId);
    const timeoutMinutes = flow?.sessionTimeout || this.DEFAULT_SESSION_TIMEOUT_MINUTES;
    
    if (minutesSinceLastMessage > timeoutMinutes) {
      console.log(`[WhatsApp Flow] Session ${session.id} timed out after ${minutesSinceLastMessage.toFixed(1)} minutes (limit: ${timeoutMinutes} min)`);
      await this.expireSession(session.id);
      return null;
    }

    return session;
  }

  private async hasCompletedSession(
    businessAccountId: string,
    flowId: string,
    senderPhone: string
  ): Promise<boolean> {
    const [row] = await db
      .select({ id: whatsappFlowSessions.id })
      .from(whatsappFlowSessions)
      .where(
        and(
          eq(whatsappFlowSessions.businessAccountId, businessAccountId),
          eq(whatsappFlowSessions.flowId, flowId),
          eq(whatsappFlowSessions.senderPhone, senderPhone),
          eq(whatsappFlowSessions.status, "completed")
        )
      )
      .limit(1);
    return !!row;
  }

  async startSession(
    businessAccountId: string,
    flowId: string,
    senderPhone: string,
    startStepKey: string,
    sessionTimeoutMinutes?: number
  ): Promise<WhatsappFlowSession> {
    await db
      .update(whatsappFlowSessions)
      .set({ status: "abandoned" })
      .where(
        and(
          eq(whatsappFlowSessions.businessAccountId, businessAccountId),
          eq(whatsappFlowSessions.senderPhone, senderPhone),
          eq(whatsappFlowSessions.status, "active")
        )
      );

    let timeoutMinutes = sessionTimeoutMinutes;
    if (!timeoutMinutes) {
      const flow = await this.getFlowById(flowId);
      timeoutMinutes = flow?.sessionTimeout || this.DEFAULT_SESSION_TIMEOUT_MINUTES;
    }
    
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + timeoutMinutes);

    const [session] = await db
      .insert(whatsappFlowSessions)
      .values({
        businessAccountId,
        flowId,
        senderPhone,
        currentStepKey: startStepKey,
        status: "active",
        collectedData: {},
        lastMessageAt: new Date(),
        expiresAt,
      })
      .returning();

    console.log(`[WhatsApp Flow] Started new session for ${senderPhone}, step: ${startStepKey}`);
    return session;
  }

  async advanceSession(
    sessionId: string,
    nextStepKey: string,
    collectedData: Record<string, any>
  ): Promise<void> {
    await db
      .update(whatsappFlowSessions)
      .set({
        currentStepKey: nextStepKey,
        collectedData,
        lastMessageAt: new Date(),
      })
      .where(eq(whatsappFlowSessions.id, sessionId));

    console.log(`[WhatsApp Flow] Advanced session ${sessionId} to step: ${nextStepKey}`);
  }

  async completeSession(sessionId: string, collectedData: Record<string, any>): Promise<void> {
    await db
      .update(whatsappFlowSessions)
      .set({
        status: "completed",
        collectedData,
        lastMessageAt: new Date(),
      })
      .where(eq(whatsappFlowSessions.id, sessionId));

    console.log(`[WhatsApp Flow] Completed session ${sessionId}`);
  }

  async expireSession(sessionId: string): Promise<void> {
    await db
      .update(whatsappFlowSessions)
      .set({ status: "expired" })
      .where(eq(whatsappFlowSessions.id, sessionId));
  }

  async processMessage(
    businessAccountId: string,
    senderPhone: string,
    message: string,
    prefetchedSession?: WhatsappFlowSession | null
  ): Promise<ProcessResult> {
    const startTime = Date.now();
    console.log(`[WhatsApp Flow] Processing message from ${senderPhone}: "${message}"`);

    const activeFlow = await this.getActiveFlow(businessAccountId);
    if (!activeFlow) {
      console.log(`[WhatsApp Flow] No active flow for business ${businessAccountId}`);
      return { handled: false, shouldFallbackToAI: true };
    }

    const steps = await this.getFlowSteps(activeFlow.id);
    console.log(`[WhatsApp Flow] [Timing] getActiveFlow+getFlowSteps: ${Date.now() - startTime}ms`);
    if (steps.length === 0) {
      console.log(`[WhatsApp Flow] Flow ${activeFlow.id} has no steps`);
      return { handled: false, shouldFallbackToAI: true };
    }

    const normalizedMessage = message.trim().toLowerCase();
    
    const triggerKeyword = activeFlow.triggerKeyword?.trim() || null;
    
    const isTriggerKeywordMatch = triggerKeyword && 
      triggerKeyword.length > 0 &&
      normalizedMessage === triggerKeyword.toLowerCase();
    
    const flowTimeout = activeFlow.sessionTimeout || this.DEFAULT_SESSION_TIMEOUT_MINUTES;
    
    if (isTriggerKeywordMatch) {
      console.log(`[WhatsApp Flow] Trigger keyword matched: "${activeFlow.triggerKeyword}" - restarting flow`);
      
      const startStep = this.getFirstActiveStep(steps);
      if (!startStep) {
        console.log(`[WhatsApp Flow] All steps are paused`);
        return { handled: false, shouldFallbackToAI: true };
      }
      const newSession = await this.startSession(
        businessAccountId,
        activeFlow.id,
        senderPhone,
        startStep.stepKey,
        flowTimeout
      );
      console.log(`[WhatsApp Flow] [Timing] startSession: ${Date.now() - startTime}ms`);

      return {
        handled: true,
        response: this.buildStepResponse(startStep),
        sessionId: newSession.id,
      };
    }
    
    let session = prefetchedSession !== undefined ? prefetchedSession : await this.getActiveSession(businessAccountId, senderPhone);
    console.log(`[WhatsApp Flow] [Timing] getActiveSession: ${Date.now() - startTime}ms`);

    if (session && this.isUpdateFlowStep(session.currentStepKey)) {
      console.log(`[WhatsApp Flow] Active update flow session detected, routing to update menu handler`);
      return this.handleUpdateMenu(businessAccountId, senderPhone, message, session, activeFlow);
    }

    if (!session) {
      if (triggerKeyword) {
        console.log(`[WhatsApp Flow] Message doesn't match trigger keyword "${triggerKeyword}"`);
        console.log(`[WhatsApp Flow] [Timing] processMessage total: ${Date.now() - startTime}ms`);
        return { handled: false, shouldFallbackToAI: activeFlow.fallbackToAI === "true" };
      }

      const hasCompletedSession = await this.hasCompletedSession(businessAccountId, activeFlow.id, senderPhone);
      if (hasCompletedSession) {
        console.log(`[WhatsApp Flow] User ${senderPhone} already completed flow — falling through to AI`);
        console.log(`[WhatsApp Flow] [Timing] processMessage total: ${Date.now() - startTime}ms`);
        return { handled: false, shouldFallbackToAI: true, skipLeadCreation: true };
      }

      const startStep = this.getFirstActiveStep(steps);
      if (!startStep) {
        console.log(`[WhatsApp Flow] All steps are paused`);
        return { handled: false, shouldFallbackToAI: true };
      }
      session = await this.startSession(
        businessAccountId,
        activeFlow.id,
        senderPhone,
        startStep.stepKey,
        flowTimeout
      );
      console.log(`[WhatsApp Flow] [Timing] startSession: ${Date.now() - startTime}ms`);

      console.log(`[WhatsApp Flow] [Timing] processMessage total: ${Date.now() - startTime}ms`);
      return {
        handled: true,
        response: this.buildStepResponse(startStep),
        sessionId: session.id,
      };
    }

    const currentStep = await this.getStepByKey(activeFlow.id, session.currentStepKey);
    if (!currentStep) {
      console.log(`[WhatsApp Flow] Current step not found: ${session.currentStepKey}`);
      await this.expireSession(session.id);
      return { handled: false, shouldFallbackToAI: true };
    }

    if ((currentStep as any).paused) {
      console.log(`[WhatsApp Flow] Current step "${currentStep.stepKey}" is paused, auto-skipping to next active step`);
      const nextActiveKey = this.getNextStepKey(currentStep.stepKey, steps);
      if (!nextActiveKey) {
        await this.completeSession(session.id, (session.collectedData as Record<string, any>) || {});
        return {
          handled: true,
          flowCompleted: true,
          collectedData: (session.collectedData as Record<string, any>) || {},
          sessionId: session.id,
          response: { type: "text", text: activeFlow.completionMessage || "Thank you! Your information has been recorded." },
        };
      }
      const nextActiveStep = await this.getStepByKey(activeFlow.id, nextActiveKey);
      if (!nextActiveStep) {
        await this.completeSession(session.id, (session.collectedData as Record<string, any>) || {});
        return { handled: true, flowCompleted: true, collectedData: (session.collectedData as Record<string, any>) || {}, sessionId: session.id };
      }
      await this.advanceSession(session.id, nextActiveKey, (session.collectedData as Record<string, any>) || {});
      return {
        handled: true,
        response: this.buildStepResponse(nextActiveStep),
        sessionId: session.id,
      };
    }

    const collectedData = (session.collectedData as Record<string, any>) || {};

    const isTextInputStep = currentStep.type === "input" || currentStep.type === "text";
    if (currentStep.saveToField && !isTextInputStep) {
      collectedData[currentStep.saveToField] = message;
    }

    let nextStepKey: string | null = null;
    const options = currentStep.options as FlowStepOptions | null;
    const nextStepMapping = currentStep.nextStepMapping as NextStepMapping | null;

    // Helper to resolve next step key - handles "__auto__" and empty values as "next in sequence"
    // Automatically skips paused steps
    const resolveNextStepKey = (stepKey: string | undefined | null): string | null => {
      if (!stepKey || stepKey === "__auto__" || stepKey === "") {
        // Find the next non-paused step in sequence
        for (let i = currentStep.stepOrder + 1; i < currentStep.stepOrder + steps.length; i++) {
          const nextStep = steps.find(s => s.stepOrder === i);
          if (nextStep && !(nextStep as any).paused) {
            return nextStep.stepKey;
          }
          if (!nextStep) break;
        }
        return null;
      }
      // Explicit step key - check if it's paused
      const targetStep = steps.find(s => s.stepKey === stepKey);
      if (targetStep && (targetStep as any).paused) {
        // Skip to next non-paused step after the target
        return this.getNextStepKey(stepKey, steps);
      }
      return stepKey;
    };

    if (currentStep.type === "buttons" && options?.buttons) {
      const selectedButton = options.buttons.find(
        (b) =>
          b.id.toLowerCase() === normalizedMessage ||
          b.title.toLowerCase() === normalizedMessage
      );

      if (selectedButton) {
        // Check if there's a specific mapping for this button
        const mappedStep = nextStepMapping?.[selectedButton.id];
        nextStepKey = resolveNextStepKey(mappedStep || currentStep.defaultNextStep);
        collectedData[currentStep.saveToField || "selection"] = selectedButton.title;
      } else {
        console.log(`[WhatsApp Flow] Invalid button selection: ${message}`);
        if (activeFlow.fallbackToAI === "true") {
          return { handled: false, shouldFallbackToAI: true, sessionId: session.id };
        }
        return {
          handled: true,
          response: this.buildStepResponse(currentStep),
          sessionId: session.id,
        };
      }
    } else if (currentStep.type === "dropdown" && options?.dropdownItems) {
      const selectedItem = options.dropdownItems.find(
        (item) =>
          item.id.toLowerCase() === normalizedMessage ||
          item.title.toLowerCase() === normalizedMessage
      );

      if (selectedItem) {
        // Check if there's a specific mapping for this item
        const mappedStep = nextStepMapping?.[selectedItem.id];
        nextStepKey = resolveNextStepKey(mappedStep || currentStep.defaultNextStep);
        collectedData[currentStep.saveToField || "selection"] = selectedItem.title;
      } else {
        console.log(`[WhatsApp Flow] Invalid dropdown selection: ${message}`);
        if (activeFlow.fallbackToAI === "true") {
          return { handled: false, shouldFallbackToAI: true, sessionId: session.id };
        }
        return {
          handled: true,
          response: this.buildStepResponse(currentStep),
          sessionId: session.id,
        };
      }
    } else if (currentStep.type === "list" && options?.sections) {
      let selectedRow: { id: string; title: string } | undefined;
      for (const section of options.sections) {
        const found = section.rows.find(
          (r) =>
            r.id.toLowerCase() === normalizedMessage ||
            r.title.toLowerCase() === normalizedMessage
        );
        if (found) {
          selectedRow = found;
          break;
        }
      }

      if (selectedRow) {
        // Check if there's a specific mapping for this row
        const mappedStep = nextStepMapping?.[selectedRow.id];
        nextStepKey = resolveNextStepKey(mappedStep || currentStep.defaultNextStep);
        collectedData[currentStep.saveToField || "selection"] = selectedRow.title;
      } else {
        console.log(`[WhatsApp Flow] Invalid list selection: ${message}`);
        if (activeFlow.fallbackToAI === "true") {
          return { handled: false, shouldFallbackToAI: true, sessionId: session.id };
        }
        return {
          handled: true,
          response: this.buildStepResponse(currentStep),
          sessionId: session.id,
        };
      }
    } else if (currentStep.type === "upload") {
      console.log(`[WhatsApp Flow] Current step is upload type - text message received: "${message}"`);

      const documentTypes = options?.documentTypes || [];
      const collectedDocs = collectedData._collectedDocuments || {};
      const collectedDocTypes = Object.keys(collectedDocs);
      const missingDocs = documentTypes.filter((d: any) => !collectedDocTypes.includes(d.docType));
      const missingMandatory = missingDocs.filter((d: any) => d.isMandatory);

      const aiResult = await this.detectUploadStepIntent(
        businessAccountId,
        message,
        documentTypes,
        collectedDocTypes
      );

      console.log(`[WhatsApp Flow] AI detected intent: "${aiResult.intent}" for upload step`);

      if (aiResult.intent === "skip") {
        if (missingDocs.length === 0) {
          const nextStepKey = currentStep.defaultNextStep || this.getNextStepKey(currentStep.stepKey, steps);
          if (nextStepKey) {
            await this.advanceSession(session.id, nextStepKey, collectedData);
            const nextStep = steps.find((s) => s.stepKey === nextStepKey);
            if (nextStep) {
              return {
                handled: true,
                response: this.buildStepResponse(nextStep),
                collectedData,
                sessionId: session.id,
              };
            }
          }
          return {
            handled: true,
            response: { type: "text", text: aiResult.response },
            flowCompleted: true,
            collectedData,
            sessionId: session.id,
          };
        }

        if (missingMandatory.length > 0) {
          await this.advanceSession(session.id, session.currentStepKey, collectedData);
          return {
            handled: true,
            response: { type: "text", text: aiResult.response },
            sessionId: session.id,
          };
        }

        const nextStepKey = currentStep.defaultNextStep || this.getNextStepKey(currentStep.stepKey, steps);
        if (nextStepKey) {
          await this.advanceSession(session.id, nextStepKey, collectedData);
          const nextStep = steps.find((s) => s.stepKey === nextStepKey);
          if (nextStep) {
            const nextResponse = this.buildStepResponse(nextStep);
            if (nextResponse) {
              nextResponse.text = `${aiResult.response}\n\n${nextResponse.text}`;
            }
            return {
              handled: true,
              response: nextResponse || { type: "text", text: aiResult.response },
              collectedData,
              sessionId: session.id,
            };
          }
        }
        return {
          handled: true,
          response: { type: "text", text: aiResult.response },
          flowCompleted: true,
          collectedData,
          sessionId: session.id,
        };
      }

      if (aiResult.intent === "compliance") {
        return {
          handled: true,
          response: { type: "text", text: aiResult.response },
          sessionId: session.id,
        };
      }

      if (aiResult.intent === "question") {
        await this.advanceSession(session.id, session.currentStepKey, collectedData);
        if (missingDocs.length > 0) {
          const docLines = missingDocs.map((d: any, index: number) => {
            const letter = String.fromCharCode(97 + index);
            const marker = d.isMandatory ? '' : ' (optional)';
            return `${letter}. ${d.label}${marker}`;
          });
          return {
            handled: true,
            response: { type: "text", text: `${aiResult.response}\n\nPlease upload the remaining documents:\n${docLines.join('\n')}` },
            sessionId: session.id,
          };
        }
        return {
          handled: true,
          response: { type: "text", text: aiResult.response },
          sessionId: session.id,
        };
      }

      await this.advanceSession(session.id, session.currentStepKey, collectedData);
      if (missingDocs.length > 0 && missingDocs.length < documentTypes.length) {
        const docLines = missingDocs.map((d: any, index: number) => {
          const letter = String.fromCharCode(97 + index);
          const marker = d.isMandatory ? '' : ' (optional)';
          return `${letter}. ${d.label}${marker}`;
        });
        return {
          handled: true,
          response: { type: "text", text: `${aiResult.response}\n\nPlease upload the remaining documents:\n${docLines.join('\n')}` },
          sessionId: session.id,
        };
      }
      return {
        handled: true,
        response: this.buildStepResponse(currentStep),
        sessionId: session.id,
      };
    } else if (currentStep.type === "input" || currentStep.type === "text") {
      const requiredFields = options?.requiredFields;
      const inputValidation = options?.inputValidation || null;

      if (!requiredFields || requiredFields.length === 0) {
        if (inputValidation) {
          const staticCheck = this.staticValidateInput(message, inputValidation);
          if (!staticCheck.valid) {
            console.log(`[WhatsApp Flow] Static validation failed for "${inputValidation}": "${message}"`);
            await this.advanceSession(session.id, session.currentStepKey, collectedData);
            return {
              handled: true,
              response: { type: "text", text: staticCheck.message },
              sessionId: session.id,
            };
          }
        }

        const intentResult = await this.detectTextStepIntent(
          businessAccountId,
          message,
          currentStep.prompt,
          currentStep.saveToField,
          inputValidation
        );

        if (intentResult.intent === "question" || intentResult.intent === "invalid") {
          console.log(`[WhatsApp Flow] Text step intent: ${intentResult.intent} — re-prompting step "${currentStep.stepKey}"`);
          await this.advanceSession(session.id, session.currentStepKey, collectedData);
          return {
            handled: true,
            response: {
              type: "text",
              text: intentResult.response,
            },
            sessionId: session.id,
          };
        }

        if (currentStep.saveToField) {
          let valueToSave = intentResult.cleanValue || message;
          if (!intentResult.cleanValue && inputValidation) {
            const fallbackExtracted = this.fallbackExtractValue(message, inputValidation);
            if (fallbackExtracted) valueToSave = fallbackExtracted;
          }
          collectedData[currentStep.saveToField] = valueToSave;
        }
      }
      
      if (requiredFields && requiredFields.length > 0) {
        if (currentStep.saveToField) {
          collectedData[currentStep.saveToField] = message;
        }

        const { extracted, missing, followUp } = await this.extractFieldsWithAI(
          businessAccountId,
          message,
          requiredFields,
          collectedData
        );
        
        Object.assign(collectedData, extracted);
        
        if (collectedData.customer_phone && !collectedData._phoneValidated) {
          const rawPhone = String(collectedData.customer_phone).replace(/[\s\-\(\)\+]/g, '');
          const digitsOnly = rawPhone.replace(/\D/g, '');

          const [phoneLenRow] = await db
            .select({ phoneNumberLength: whatsappSettings.phoneNumberLength })
            .from(whatsappSettings)
            .where(eq(whatsappSettings.businessAccountId, businessAccountId))
            .limit(1);
          const expectedLen = phoneLenRow?.phoneNumberLength ?? 10;

          let cleanPhone = digitsOnly;
          if (expectedLen === 10 && digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
            cleanPhone = digitsOnly.slice(2);
          } else if (expectedLen === 10 && digitsOnly.length === 11 && digitsOnly.startsWith('0')) {
            cleanPhone = digitsOnly.slice(1);
          }

          if (cleanPhone.length !== expectedLen) {
            delete collectedData.customer_phone;
            return {
              handled: true,
              response: {
                type: "text",
                text: `Please enter a valid ${expectedLen}-digit mobile number.`,
              },
              sessionId: session.id,
            };
          }

          collectedData.customer_phone = cleanPhone;
          collectedData._phoneValidated = true;
        }

        if (collectedData.customer_phone && !collectedData._phoneChecked) {
          collectedData._phoneChecked = true;
          const dupResult = await this.checkDuplicatePhone(
            businessAccountId,
            collectedData.customer_phone,
            session.id
          );
          if (dupResult.isDuplicate && dupResult.existingLeadId) {
            console.log(`[WhatsApp Flow] Duplicate phone detected: ${collectedData.customer_phone} — lead ${dupResult.existingLeadId} exists (${dupResult.hoursAgo}h ago).`);

            const [dupSettings] = await db
              .select({ updateLeadEnabled: whatsappSettings.updateLeadEnabled, newApplicationCooldownDays: whatsappSettings.newApplicationCooldownDays })
              .from(whatsappSettings)
              .where(eq(whatsappSettings.businessAccountId, businessAccountId))
              .limit(1);
            const isUpdateEnabled = dupSettings?.updateLeadEnabled !== "false";

            const [existingLead] = await db
              .select()
              .from(whatsappLeads)
              .where(eq(whatsappLeads.id, dupResult.existingLeadId))
              .limit(1);

            if (existingLead) {
              const existingExtracted = (existingLead.extractedData as Record<string, any>) || {};
              const existingDocs = existingExtracted._documents || existingExtracted._collectedDocuments || {};

              if (!isUpdateEnabled) {
                const cooldownDays = dupSettings?.newApplicationCooldownDays ?? 7;
                if (cooldownDays > 0) {
                  const daysSinceCreation = (Date.now() - new Date(existingLead.createdAt).getTime()) / (1000 * 60 * 60 * 24);
                  if (daysSinceCreation < cooldownDays) {
                    const daysRemaining = Math.ceil(cooldownDays - daysSinceCreation);
                    return {
                      handled: true,
                      response: {
                        type: "text",
                        text: `An application with this mobile number already exists. You cannot start a new application yet. Please wait ${daysRemaining} more day${daysRemaining !== 1 ? 's' : ''}.`,
                      },
                      sessionId: session.id,
                    };
                  }
                }
              } else {
                await this.completeSession(session.id, collectedData);

                const updateSession = await this.startUpdateSession(
                  businessAccountId,
                  activeFlow.id,
                  senderPhone,
                  this.UPDATE_MENU_STEP,
                  existingLead.id,
                  { _collectedDocuments: existingDocs },
                  flowTimeout
                );

                const docLabels = Object.keys(existingDocs).map(key => {
                  const doc = existingDocs[key];
                  return doc?.label || key.replace(/_/g, " ");
                });
                const docsOnFile = docLabels.length > 0 ? `\nDocuments on file: ${docLabels.join(", ")}` : "";

                return {
                  handled: true,
                  response: {
                    type: "buttons",
                    text: `An application with this mobile number already exists.${docsOnFile}\n\nWhat would you like to do?`,
                    buttons: [
                      { id: "add_docs", title: "Add Documents" },
                      { id: "update_details", title: "Update Details" },
                      { id: "start_new", title: "Start New" },
                    ],
                  },
                  sessionId: updateSession.id,
                };
              }
            }
          }
        }

        if (missing.length > 0) {
          console.log(`[WhatsApp Flow] Missing fields: ${missing.join(", ")}`);
          await this.advanceSession(session.id, session.currentStepKey, collectedData);
          
          const followUpMessage = followUp || this.generateMissingFieldsPromptStatic(missing);
          return {
            handled: true,
            response: {
              type: "text",
              text: followUpMessage,
            },
            sessionId: session.id,
          };
        }
        
        // All required fields collected - proceed to next step
        console.log(`[WhatsApp Flow] All required fields collected: ${JSON.stringify(extracted)}`);
      }
      
      nextStepKey = resolveNextStepKey(currentStep.defaultNextStep);
    }

    const completionMsg = activeFlow.completionMessage || "Thank you! Your information has been recorded.";

    if (!nextStepKey) {
      await this.completeSession(session.id, collectedData);
      return {
        handled: true,
        flowCompleted: true,
        collectedData,
        sessionId: session.id,
        response: {
          type: "text",
          text: completionMsg,
        },
      };
    }

    if (nextStepKey === "end" || nextStepKey === "complete") {
      await this.completeSession(session.id, collectedData);
      return {
        handled: true,
        flowCompleted: true,
        collectedData,
        sessionId: session.id,
        response: {
          type: "text",
          text: completionMsg,
        },
      };
    }

    const nextStep = await this.getStepByKey(activeFlow.id, nextStepKey);
    if (!nextStep) {
      console.log(`[WhatsApp Flow] Next step not found: ${nextStepKey}`);
      await this.completeSession(session.id, collectedData);
      return {
        handled: true,
        flowCompleted: true,
        collectedData,
        sessionId: session.id,
      };
    }

    await this.advanceSession(session.id, nextStepKey, collectedData);

    if (nextStep.type === "end") {
      await this.completeSession(session.id, collectedData);
      console.log(`[WhatsApp Flow] [Timing] processMessage total: ${Date.now() - startTime}ms`);
      return {
        handled: true,
        flowCompleted: true,
        collectedData,
        sessionId: session.id,
        response: {
          type: "text",
          text: nextStep.prompt,
        },
      };
    }

    console.log(`[WhatsApp Flow] [Timing] processMessage total: ${Date.now() - startTime}ms`);
    return {
      handled: true,
      response: this.buildStepResponse(nextStep),
      collectedData: Object.keys(collectedData).length > 0 ? collectedData : undefined,
      sessionId: session.id,
    };
  }

  private buildStepResponse(step: WhatsappFlowStep): ProcessResult["response"] {
    const options = step.options as FlowStepOptions | null;

    switch (step.type) {
      case "buttons":
        return {
          type: "buttons",
          text: step.prompt,
          buttons: options?.buttons || [],
        };

      case "dropdown":
        return {
          type: "list",
          text: step.prompt,
          sections: [{
            title: "Options",
            rows: (options?.dropdownItems || []).map(item => ({
              id: item.id,
              title: item.title,
            })),
          }],
          buttonText: "Select Option",
        };

      case "list":
        return {
          type: "list",
          text: step.prompt,
          sections: options?.sections || [],
          buttonText: options?.buttonText || "Select",
        };

      case "upload":
        let uploadMessage = step.prompt;
        
        // Append document types to the message if any are configured
        if (options?.documentTypes && options.documentTypes.length > 0) {
          const docLines = options.documentTypes.map((d, index) => {
            const letter = String.fromCharCode(97 + index); // a, b, c, etc.
            const marker = d.isMandatory ? '' : ' (optional)';
            return `${letter}. ${d.label}${marker}`;
          });
          
          uploadMessage = `${uploadMessage}\n\nPlease upload:\n${docLines.join('\n')}`;
        }
        
        return {
          type: "text",
          text: uploadMessage,
        };

      case "text":
      case "input":
      case "end":
      default:
        let messageText = step.prompt;
        
        if (options?.selectedFields && options.selectedFields.length > 0) {
          const fieldLines = options.selectedFields.map((f, index) => {
            const letter = String.fromCharCode(97 + index);
            const label = f.fieldLabel || f.fieldKey;
            const marker = f.isRequired ? '' : ' (optional)';
            return `${letter}. ${label}${marker}`;
          });
          
          messageText = `${messageText}\n\n${fieldLines.join('\n')}`;
        }
        
        return {
          type: "text",
          text: messageText,
        };
    }
  }

  async getAllFlows(businessAccountId: string): Promise<WhatsappFlow[]> {
    return await db
      .select()
      .from(whatsappFlows)
      .where(eq(whatsappFlows.businessAccountId, businessAccountId))
      .orderBy(desc(whatsappFlows.createdAt));
  }

  async createFlow(
    businessAccountId: string,
    name: string,
    description?: string,
    completionMessage?: string
  ): Promise<WhatsappFlow> {
    const [flow] = await db
      .insert(whatsappFlows)
      .values({
        businessAccountId,
        name,
        description,
        isActive: "false",
        fallbackToAI: "true",
        ...(completionMessage ? { completionMessage } : {}),
      })
      .returning();

    console.log(`[WhatsApp Flow] Created flow: ${flow.id}`);
    this.invalidateFlowCache(businessAccountId);
    return flow;
  }

  async updateFlow(
    flowId: string,
    updates: Partial<{
      name: string;
      description: string | null;
      isActive: string;
      triggerKeyword: string | null;
      fallbackToAI: string;
      sessionTimeout: number | null;
      completionMessage: string | null;
    }>
  ): Promise<WhatsappFlow | null> {
    if (updates.isActive === "true") {
      const [flow] = await db.select().from(whatsappFlows).where(eq(whatsappFlows.id, flowId));
      if (flow) {
        await db
          .update(whatsappFlows)
          .set({ isActive: "false" })
          .where(
            and(
              eq(whatsappFlows.businessAccountId, flow.businessAccountId),
              sql`${whatsappFlows.id} != ${flowId}`
            )
          );
      }
    }

    const [updated] = await db
      .update(whatsappFlows)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(whatsappFlows.id, flowId))
      .returning();

    if (updated) this.invalidateFlowCache(updated.businessAccountId);
    return updated || null;
  }

  async deleteFlow(flowId: string): Promise<void> {
    const [flow] = await db.select({ bid: whatsappFlows.businessAccountId }).from(whatsappFlows).where(eq(whatsappFlows.id, flowId)).limit(1);
    await db.delete(whatsappFlows).where(eq(whatsappFlows.id, flowId));
    if (flow) this.invalidateFlowCache(flow.bid);
    console.log(`[WhatsApp Flow] Deleted flow: ${flowId}`);
  }

  async createStep(
    flowId: string,
    stepData: {
      stepKey: string;
      stepOrder: number;
      type: string;
      prompt: string;
      options?: FlowStepOptions;
      nextStepMapping?: NextStepMapping;
      defaultNextStep?: string;
      saveToField?: string;
    }
  ): Promise<WhatsappFlowStep> {
    const [step] = await db
      .insert(whatsappFlowSteps)
      .values({
        flowId,
        ...stepData,
      })
      .returning();

    console.log(`[WhatsApp Flow] Created step: ${step.id} (${step.stepKey})`);
    this.stepsCache.delete(flowId);
    return step;
  }

  async updateStep(
    stepId: string,
    updates: Partial<{
      stepKey: string;
      stepOrder: number;
      type: string;
      prompt: string;
      options: FlowStepOptions;
      nextStepMapping: NextStepMapping;
      defaultNextStep: string;
      saveToField: string;
    }>
  ): Promise<WhatsappFlowStep | null> {
    const [updated] = await db
      .update(whatsappFlowSteps)
      .set(updates)
      .where(eq(whatsappFlowSteps.id, stepId))
      .returning();

    if (updated) this.stepsCache.delete(updated.flowId);
    return updated || null;
  }

  async deleteStep(stepId: string): Promise<void> {
    // Get the step first to know its flowId and order
    const [stepToDelete] = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.id, stepId))
      .limit(1);

    if (!stepToDelete) {
      console.log(`[WhatsApp Flow] Step not found for deletion: ${stepId}`);
      return;
    }

    const flowId = stepToDelete.flowId;
    const deletedOrder = stepToDelete.stepOrder;

    // Get the old stepKey for updating references
    const deletedStepKey = stepToDelete.stepKey;

    // Delete the step
    await db.delete(whatsappFlowSteps).where(eq(whatsappFlowSteps.id, stepId));
    console.log(`[WhatsApp Flow] Deleted step: ${stepId}`);

    // Get remaining steps in order
    const remainingSteps = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.flowId, flowId))
      .orderBy(whatsappFlowSteps.stepOrder);

    // Build a mapping of old stepKey -> new stepKey
    const keyMapping: Record<string, string> = {};
    for (let i = 0; i < remainingSteps.length; i++) {
      const oldKey = remainingSteps[i].stepKey;
      const newKey = String(i + 1);
      if (oldKey !== newKey) {
        keyMapping[oldKey] = newKey;
      }
    }

    // Update stepOrder and stepKey for all remaining steps
    for (let i = 0; i < remainingSteps.length; i++) {
      const newKey = String(i + 1);
      await db
        .update(whatsappFlowSteps)
        .set({ stepOrder: i, stepKey: newKey })
        .where(eq(whatsappFlowSteps.id, remainingSteps[i].id));
    }

    // Update Go-to references in buttons and dropdown options
    await this.updateGoToReferences(flowId, keyMapping, deletedStepKey);

    this.stepsCache.delete(flowId);
    console.log(`[WhatsApp Flow] Renumbered ${remainingSteps.length} remaining steps with new stepKeys`);
  }

  private async updateGoToReferences(
    flowId: string,
    keyMapping: Record<string, string>,
    deletedStepKey?: string
  ): Promise<void> {
    // Get all steps in this flow to update their Go-to references
    const steps = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.flowId, flowId))
      .orderBy(whatsappFlowSteps.stepOrder);

    // Helper to get next step key or null if no next step exists
    const getNextStepKey = (currentStepOrder: number): string | null => {
      const nextStep = steps.find(s => s.stepOrder === currentStepOrder + 1);
      return nextStep ? keyMapping[nextStep.stepKey] || nextStep.stepKey : null;
    };

    for (const step of steps) {
      let needsUpdate = false;
      const options = step.options as any || {};
      let updatedOptions = { ...options };
      let updatedDefaultNextStep: string | null = step.defaultNextStep;

      // Update defaultNextStep reference
      if (step.defaultNextStep) {
        if (deletedStepKey && step.defaultNextStep === deletedStepKey) {
          // If pointing to deleted step, use the next sequential step or clear it
          const nextKey = getNextStepKey(step.stepOrder);
          updatedDefaultNextStep = nextKey;
          needsUpdate = true;
        } else if (keyMapping[step.defaultNextStep]) {
          updatedDefaultNextStep = keyMapping[step.defaultNextStep];
          needsUpdate = true;
        }
      }

      // Update button nextStep references (stored in options.buttons)
      if (options.buttons && Array.isArray(options.buttons)) {
        updatedOptions.buttons = options.buttons.map((btn: any) => {
          if (btn.nextStep) {
            // If this points to the deleted step, use next sequential step
            if (deletedStepKey && btn.nextStep === deletedStepKey) {
              needsUpdate = true;
              const nextKey = getNextStepKey(step.stepOrder);
              return { ...btn, nextStep: nextKey || undefined };
            }
            // If this points to a renamed step, update it
            if (keyMapping[btn.nextStep]) {
              needsUpdate = true;
              return { ...btn, nextStep: keyMapping[btn.nextStep] };
            }
          }
          return btn;
        });
      }

      // Update dropdown item nextStep references (stored in options.dropdownItems)
      if (options.dropdownItems && Array.isArray(options.dropdownItems)) {
        updatedOptions.dropdownItems = options.dropdownItems.map((item: any) => {
          if (item.nextStep) {
            // If this points to the deleted step, use next sequential step
            if (deletedStepKey && item.nextStep === deletedStepKey) {
              needsUpdate = true;
              const nextKey = getNextStepKey(step.stepOrder);
              return { ...item, nextStep: nextKey || undefined };
            }
            // If this points to a renamed step, update it
            if (keyMapping[item.nextStep]) {
              needsUpdate = true;
              return { ...item, nextStep: keyMapping[item.nextStep] };
            }
          }
          return item;
        });
      }

      // Also update nextStepMapping if present
      if (step.nextStepMapping) {
        const nextStepMapping = step.nextStepMapping as Record<string, string>;
        let updatedMapping: Record<string, string> = {};
        let mappingNeedsUpdate = false;

        for (const [key, value] of Object.entries(nextStepMapping)) {
          if (deletedStepKey && value === deletedStepKey) {
            const nextKey = getNextStepKey(step.stepOrder);
            if (nextKey) {
              updatedMapping[key] = nextKey;
            }
            // If no next step, just remove this mapping entry
            mappingNeedsUpdate = true;
          } else if (keyMapping[value]) {
            updatedMapping[key] = keyMapping[value];
            mappingNeedsUpdate = true;
          } else {
            updatedMapping[key] = value;
          }
        }

        if (mappingNeedsUpdate) {
          needsUpdate = true;
          await db
            .update(whatsappFlowSteps)
            .set({ nextStepMapping: updatedMapping })
            .where(eq(whatsappFlowSteps.id, step.id));
        }
      }

      if (needsUpdate) {
        await db
          .update(whatsappFlowSteps)
          .set({ 
            options: updatedOptions,
            defaultNextStep: updatedDefaultNextStep 
          })
          .where(eq(whatsappFlowSteps.id, step.id));
        console.log(`[WhatsApp Flow] Updated Go-to references in step ${step.id}`);
      }
    }
  }

  async reorderSteps(flowId: string, stepIds: string[]): Promise<void> {
    // Get existing steps for this flow to validate
    const existingSteps = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.flowId, flowId));

    const existingIds = new Set(existingSteps.map((s) => s.id));
    const stepMap = new Map(existingSteps.map((s) => [s.id, s]));

    // Validate all provided stepIds belong to this flow
    const validStepIds = stepIds.filter((id) => existingIds.has(id));

    if (validStepIds.length === 0) {
      console.log(`[WhatsApp Flow] No valid step IDs provided for reordering flow ${flowId}`);
      return;
    }

    // Build a mapping of old stepKey -> new stepKey
    const keyMapping: Record<string, string> = {};
    for (let i = 0; i < validStepIds.length; i++) {
      const step = stepMap.get(validStepIds[i]);
      if (step) {
        const oldKey = step.stepKey;
        const newKey = String(i + 1);
        if (oldKey !== newKey) {
          keyMapping[oldKey] = newKey;
        }
      }
    }

    // Update each step's order and stepKey based on its position in the array
    for (let i = 0; i < validStepIds.length; i++) {
      const newKey = String(i + 1);
      await db
        .update(whatsappFlowSteps)
        .set({ stepOrder: i, stepKey: newKey })
        .where(
          and(
            eq(whatsappFlowSteps.id, validStepIds[i]),
            eq(whatsappFlowSteps.flowId, flowId)
          )
        );
    }

    // Update Go-to references in buttons and dropdown options
    if (Object.keys(keyMapping).length > 0) {
      await this.updateGoToReferences(flowId, keyMapping);
    }

    this.stepsCache.delete(flowId);
    console.log(`[WhatsApp Flow] Reordered ${validStepIds.length} steps for flow ${flowId} with updated stepKeys`);
  }

  private isPdfFile(url: string): boolean {
    const urlLower = url.toLowerCase();
    return urlLower.endsWith('.pdf') || urlLower.includes('.pdf');
  }

  private async downloadFile(url: string): Promise<Buffer | null> {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30000);
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (!response.ok) {
        console.error(`[WhatsApp Flow] Failed to download file: ${response.status}`);
        return null;
      }
      const arrayBuffer = await response.arrayBuffer();
      return Buffer.from(arrayBuffer);
    } catch (error: any) {
      console.error("[WhatsApp Flow] File download error:", error.message);
      return null;
    }
  }

  private clearPdfPendingState(collectedData: Record<string, any>) {
    delete collectedData._pendingPdfUrl;
    delete collectedData._pendingPdfFilename;
    delete collectedData._pdfPasswordAttempts;
    delete collectedData._pendingBankStatement;
  }

  private async skipPdfPassword(
    session: any,
    activeFlowId: string,
    collectedData: Record<string, any>
  ): Promise<ProcessResult> {
    this.clearPdfPendingState(collectedData);
    if (session.businessAccountId && session.senderPhone) {
      this.pendingPdfPasswordKeys.delete(`${session.businessAccountId}:${session.senderPhone}`);
    }
    await this.updateSessionData(session.id, collectedData);

    const steps = await this.getFlowSteps(activeFlowId);
    const currentStep = steps.find((s) => s.stepKey === session.currentStepKey);
    if (!currentStep) {
      return {
        handled: true,
        response: { type: "text", text: "Skipped. Please upload a photo of the document instead." },
        sessionId: session.id,
      };
    }

    const skipMsg = "No problem, skipping the password. You can upload a photo of the document instead if needed.";

    const options = currentStep.options as FlowStepOptions | null;
    const documentTypes = options?.documentTypes || [];
    const collectedDocs = collectedData._collectedDocuments || {};
    const collectedDocTypes = Object.keys(collectedDocs);

    const mandatoryDocs = documentTypes.filter((d: any) => d.isMandatory).map((d: any) => d.docType);
    const missingMandatory = mandatoryDocs.filter((d: string) => !collectedDocTypes.includes(d));

    if (missingMandatory.length === 0) {
      console.log(`[WhatsApp Flow] PDF skipped and all mandatory docs already collected/rejected — advancing step`);
      const nextStepKey = currentStep.defaultNextStep || this.getNextStepKey(currentStep.stepKey, steps);

      if (nextStepKey) {
        await this.updateSessionStep(session.id, nextStepKey);
        const nextStep = steps.find((s) => s.stepKey === nextStepKey);
        if (nextStep) {
          return {
            handled: true,
            response: this.buildStepResponse(nextStep),
            collectedData,
            sessionId: session.id,
          };
        }
      }

      return {
        handled: true,
        response: { type: "text", text: "Thank you! All documents have been received." },
        flowCompleted: true,
        collectedData,
        sessionId: session.id,
      };
    }

    const missingDocs = documentTypes.filter((d: any) => !collectedDocTypes.includes(d.docType));
    const docLines = missingDocs.map((d: any, index: number) => {
      const letter = String.fromCharCode(97 + index);
      const marker = d.isMandatory ? '' : ' (optional)';
      return `${letter}. ${d.label}${marker}`;
    });

    let responseMsg = skipMsg;
    if (docLines.length > 0) {
      responseMsg += `\n\nPlease upload the remaining documents:\n${docLines.join('\n')}`;
    }

    return {
      handled: true,
      response: {
        type: "text",
        text: responseMsg,
      },
      sessionId: session.id,
    };
  }

  async processPdfPassword(
    businessAccountId: string,
    senderPhone: string,
    password: string
  ): Promise<ProcessResult> {
    console.log(`[WhatsApp Flow] Processing PDF password from ${senderPhone}`);

    const activeFlow = await this.getActiveFlow(businessAccountId);
    if (!activeFlow) return { handled: false, shouldFallbackToAI: true };

    const session = await this.getActiveSession(businessAccountId, senderPhone);
    if (!session) return { handled: false, shouldFallbackToAI: true };

    const collectedData = (session.collectedData as Record<string, any>) || {};
    const pendingPdfUrl = collectedData._pendingPdfUrl;
    const pendingPdfFilename = collectedData._pendingPdfFilename;

    if (!pendingPdfUrl) {
      return { handled: false, shouldFallbackToAI: true };
    }

    const normalizedInput = password.trim().toLowerCase();
    if (normalizedInput === "skip" || normalizedInput === "skip_pdf_password") {
      console.log(`[WhatsApp Flow] User skipped PDF password`);
      return this.skipPdfPassword(session, activeFlow.id, collectedData);
    }

    const attempts = (collectedData._pdfPasswordAttempts || 0) + 1;
    collectedData._pdfPasswordAttempts = attempts;
    const maxAttempts = 3;

    const { documentIdentificationService } = await import("./documentIdentificationService");

    const pdfBuffer = await this.downloadFile(pendingPdfUrl);
    if (!pdfBuffer) {
      this.clearPdfPendingState(collectedData);
      this.pendingPdfPasswordKeys.delete(`${businessAccountId}:${senderPhone}`);
      await this.updateSessionData(session.id, collectedData);
      return {
        handled: true,
        response: {
          type: "text",
          text: "Sorry, the document could not be downloaded. It may have expired. Please upload it again.",
        },
        sessionId: session.id,
      };
    }

    const pdfResult = await documentIdentificationService.extractTextFromPdf(pdfBuffer, password);

    if (!pdfResult.success) {
      if (pdfResult.isPasswordProtected) {
        if (attempts >= maxAttempts) {
          console.log(`[WhatsApp Flow] Max password attempts (${maxAttempts}) reached, auto-skipping`);
          return this.skipPdfPassword(session, activeFlow.id, collectedData);
        }
        await this.updateSessionData(session.id, collectedData);
        const remaining = maxAttempts - attempts;
        return {
          handled: true,
          response: {
            type: "buttons",
            text: `That password didn't work. You have ${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} left. Please try again or tap Skip to continue without it.`,
            buttons: [{ id: "skip_pdf_password", title: "Skip" }],
          },
          sessionId: session.id,
        };
      }
      if (pdfResult.isScannedDocument && pdfBuffer) {
        console.log(`[WhatsApp Flow] Scanned PDF detected (password flow), falling back to vision AI`);
        this.clearPdfPendingState(collectedData);
        this.pendingPdfPasswordKeys.delete(`${businessAccountId}:${senderPhone}`);
        await this.updateSessionData(session.id, collectedData);
        try {
          const visionResults = await documentIdentificationService.identifyDocumentFromPdfImages(businessAccountId, pdfBuffer);
          const validResults = visionResults.filter(r => r.documentType !== 'unknown');
          if (validResults.length > 0) {
            let lastResult: ProcessResult | null = null;
            for (const vResult of validResults) {
              const vCollectedData = (session.collectedData as Record<string, any>) || {};
              lastResult = await this.handleDocumentResultBatched(session, activeFlow.id, vResult, vCollectedData, `${businessAccountId}:${senderPhone}`, businessAccountId, senderPhone, pendingPdfUrl);
            }
            return lastResult!;
          }
        } catch (visionError: any) {
          console.error('[WhatsApp Flow] Vision fallback for scanned PDF (password flow) failed:', visionError.message);
        }
      }

      this.clearPdfPendingState(collectedData);
      this.pendingPdfPasswordKeys.delete(`${businessAccountId}:${senderPhone}`);
      await this.updateSessionData(session.id, collectedData);
      return {
        handled: true,
        response: {
          type: "text",
          text: pdfResult.error || "Could not read this PDF. Please upload a photo of the document instead.",
        },
        sessionId: session.id,
      };
    }

    const wasPendingBankStatement = collectedData._pendingBankStatement;
    this.clearPdfPendingState(collectedData);
    this.pendingPdfPasswordKeys.delete(`${businessAccountId}:${senderPhone}`);
    collectedData._bankStatementPassword = password;

    const latestSession = await this.getActiveSession(businessAccountId, senderPhone);
    const freshSession = latestSession || session;
    const freshCollectedData = {
      ...(freshSession.collectedData as Record<string, any>) || {},
      ...collectedData,
    };
    if (freshCollectedData._pendingPdfUrl) delete freshCollectedData._pendingPdfUrl;
    if (freshCollectedData._pendingPdfFilename) delete freshCollectedData._pendingPdfFilename;
    if (freshCollectedData._pdfPasswordAttempts) delete freshCollectedData._pdfPasswordAttempts;
    if (freshCollectedData._pendingBankStatement) delete freshCollectedData._pendingBankStatement;

    await this.updateSessionData(freshSession.id, freshCollectedData);

    if (wasPendingBankStatement) {
      console.log(`[WhatsApp Flow] Bank statement PDF unlocked — skipping AI identification, storing directly as bank_statement`);
      const syntheticResult = {
        documentType: 'bank_statement',
        confidence: 1.0,
        extractedData: {},
        isValid: true,
        validationNotes: 'Accepted as bank statement (user upload, AI skipped)',
      };
      return this.handleDocumentResult(freshSession, activeFlow.id, syntheticResult, freshCollectedData, pendingPdfUrl);
    }

    const result = await documentIdentificationService.identifyDocumentFromText(businessAccountId, pdfResult.text!);

    const steps = await this.getFlowSteps(activeFlow.id);
    const currentStep = steps.find((s) => s.stepKey === freshSession.currentStepKey);
    if (currentStep && currentStep.type !== "upload") {
      const uploadStep = steps.find((s) => s.type === "upload");
      if (uploadStep && result && result.documentType !== "unknown") {
        const uploadOptions = uploadStep.options as any;
        const uploadDocTypes = uploadOptions?.documentTypes || [];
        const expectedTypes = uploadDocTypes.map((d: any) => d.docType);
        if (expectedTypes.includes(result.documentType)) {
          const collectedDocs = freshCollectedData._collectedDocuments || {};
          const retroEntry: Record<string, any> = {
            documentType: result.documentType,
            confidence: result.confidence,
            extractedData: result.extractedData,
            isValid: result.isValid,
            uploadedAt: new Date().toISOString(),
            side: result.side || 'front',
          };
          const existingRetroDoc = collectedDocs[result.documentType];
          if (existingRetroDoc) {
            if (!existingRetroDoc.additionalPhotos) existingRetroDoc.additionalPhotos = [];
            existingRetroDoc.additionalPhotos.push(retroEntry);
            if (result.extractedData?.documentNumber && !existingRetroDoc.extractedData?.documentNumber) {
              existingRetroDoc.extractedData = { ...existingRetroDoc.extractedData, ...result.extractedData };
            }
          } else {
            collectedDocs[result.documentType] = retroEntry;
          }
          freshCollectedData._collectedDocuments = collectedDocs;
          await this.updateSessionData(freshSession.id, freshCollectedData);

          const docLabel = uploadDocTypes.find((d: any) => d.docType === result.documentType)?.label || result.documentType;
          console.log(`[WhatsApp Flow] PDF password processed after step advanced - stored ${docLabel} retroactively (no message sent)`);
          return {
            handled: true,
            collectedData: freshCollectedData,
            sessionId: freshSession.id,
          };
        }
      }
    }

    return this.handleDocumentResult(freshSession, activeFlow.id, result, freshCollectedData, pendingPdfUrl);
  }

  private async sendUploadAcknowledgment(businessAccountId: string, senderPhone: string, sessionId: string): Promise<void> {
    try {
      const { whatsappService } = await import("./whatsappService");
      const settings = await whatsappService.getSettings(businessAccountId);
      if (!settings?.msg91AuthKey || !settings?.msg91IntegratedNumberId) return;
      const { whatsappAutoReplyService } = await import("./whatsappAutoReplyService");
      await whatsappAutoReplyService.sendFlowResponse(
        settings,
        senderPhone,
        { type: "text", text: "Analyzing your document..." },
        sessionId
      );
    } catch (err) {
      console.error("[WhatsApp Flow] Failed to send upload ack:", err);
    }
  }

  async processImageUpload(
    businessAccountId: string,
    senderPhone: string,
    imageUrl: string,
    filename?: string,
    preDownloadedBuffer?: Buffer
  ): Promise<ProcessResult> {
    console.log(`[WhatsApp Flow] Processing image upload from ${senderPhone}`);

    const activeFlow = await this.getActiveFlow(businessAccountId);
    if (!activeFlow) {
      console.log(`[WhatsApp Flow] No active flow for business ${businessAccountId}`);
      return { handled: false, shouldFallbackToAI: true };
    }

    const session = await this.getActiveSession(businessAccountId, senderPhone);

    if (!session) {
      return { handled: false, shouldFallbackToAI: true };
    }

    const steps = await this.getFlowSteps(activeFlow.id);

    if (this.isUpdateFlowStep(session.currentStepKey)) {
      if (session.currentStepKey === this.UPDATE_ADD_DOCS_STEP || session.currentStepKey === this.UPDATE_MENU_STEP) {
        if (session.currentStepKey === this.UPDATE_MENU_STEP) {
          const collectedData = (session.collectedData as Record<string, any>) || {};
          await this.advanceSession(session.id, this.UPDATE_ADD_DOCS_STEP, collectedData);
        }
        const uploadStep = steps.find(s => s.type === "upload");
        if (!uploadStep) {
          console.log(`[WhatsApp Flow] No upload step found in flow for update mode`);
          return { handled: false, shouldFallbackToAI: true };
        }
        const options = uploadStep.options as FlowStepOptions | null;
        const documentTypes = options?.documentTypes || [];
        if (documentTypes.length === 0) {
          return { handled: false, shouldFallbackToAI: true };
        }
        const lockKey = `${businessAccountId}:${senderPhone}`;
        this.cancelUploadDebounce(lockKey);
        if (this.shouldSendAck(lockKey)) {
          this.sendUploadAcknowledgment(businessAccountId, senderPhone, session.id).catch(err =>
            console.error("[WhatsApp Flow] Ack message error:", err)
          );
        }
        const pendingCount = (this.pendingUploadCount.get(lockKey) || 0) + 1;
        this.pendingUploadCount.set(lockKey, pendingCount);
        const decrementPending = () => {
          const current = this.pendingUploadCount.get(lockKey) || 1;
          const remaining = current - 1;
          if (remaining <= 0) {
            this.pendingUploadCount.delete(lockKey);
            this.uploadAckSent.delete(lockKey);
          } else {
            this.pendingUploadCount.set(lockKey, remaining);
          }
        };
        return this.withUploadLock(lockKey, async () => {
          const freshSession = await this.getActiveSession(businessAccountId, senderPhone);
          if (!freshSession) { decrementPending(); return { handled: false, shouldFallbackToAI: true }; }

          const { documentIdentificationService } = await import("./documentIdentificationService");
          let identifyUrl = imageUrl;
          if (preDownloadedBuffer) {
            const mimeType = this.guessMimeType(imageUrl, filename);
            identifyUrl = `data:${mimeType};base64,${preDownloadedBuffer.toString('base64')}`;
          }
          const result = await documentIdentificationService.identifyDocument(businessAccountId, identifyUrl);

          const freshCollectedData = (freshSession.collectedData as Record<string, any>) || {};
          const collectedDocs = freshCollectedData._collectedDocuments || {};

          if (result.documentType === "unknown" || result.confidence < 0.3) {
            decrementPending();
            return {
              handled: true,
              response: { type: "text", text: "Could not identify this document. Please upload a clearer image of your PAN, Aadhaar, or Bank Statement." },
              sessionId: freshSession.id,
            };
          }

          const matchedType = documentTypes.find((d: any) => d.docType === result.documentType)?.docType || result.documentType;
          const docEntry: Record<string, any> = {
            documentType: result.documentType,
            confidence: result.confidence,
            extractedData: result.extractedData,
            isValid: result.isValid,
            uploadedAt: new Date().toISOString(),
            side: result.side || 'front',
            sourceMediaUrl: imageUrl,
            label: documentTypes.find((d: any) => d.docType === matchedType)?.label || matchedType.replace(/_/g, " "),
          };

          const existingDoc = collectedDocs[matchedType];
          if (existingDoc) {
            const existingNumber = existingDoc.extractedData?.documentNumber;
            const newNumber = result.extractedData?.documentNumber;
            const isSameDocument = !existingNumber || !newNumber || existingNumber === newNumber;
            if (isSameDocument) {
              const existingSide = existingDoc.side || 'front';
              const newSide = result.side || 'front';
              if (existingSide !== newSide) {
                const existingAdditional = existingDoc.additionalPhotos || [];
                docEntry.side = newSide;
                const sameSideIndex = existingAdditional.findIndex((p: any) => (p.side || 'front') === newSide);
                if (sameSideIndex >= 0) existingAdditional[sameSideIndex] = docEntry;
                else existingAdditional.push(docEntry);
                existingDoc.additionalPhotos = existingAdditional;
                existingDoc.extractedData = { ...existingDoc.extractedData, ...result.extractedData };
              } else {
                docEntry.extractedData = { ...existingDoc.extractedData, ...result.extractedData };
                docEntry.additionalPhotos = existingDoc.additionalPhotos || [];
                collectedDocs[matchedType] = docEntry;
              }
            } else {
              collectedDocs[matchedType] = docEntry;
            }
          } else {
            collectedDocs[matchedType] = docEntry;
          }

          freshCollectedData._collectedDocuments = collectedDocs;
          await this.updateSessionData(freshSession.id, freshCollectedData);
          decrementPending();

          const docLabel = docEntry.label || matchedType.replace(/_/g, " ");
          const cancelled = await this.waitForMoreUploads(lockKey);
          if (cancelled) {
            return { handled: true, sessionId: freshSession.id };
          }

          const allDocLabels = Object.keys(collectedDocs).map(key => {
            const d = collectedDocs[key];
            return d?.label || key.replace(/_/g, " ");
          });

          return {
            handled: true,
            collectedData: freshCollectedData,
            response: {
              type: "text",
              text: `${docLabel} received and updated!\n\nDocuments on file: ${allDocLabels.join(", ")}.\n\nUpload more documents or type "done" when finished.`,
            },
            sessionId: freshSession.id,
          };
        });
      }
    }

    const currentStep = steps.find((s) => s.stepKey === session.currentStepKey);

    if (!currentStep || currentStep.type !== "upload") {
      console.log(`[WhatsApp Flow] Current step is not an upload step`);
      return { handled: false, shouldFallbackToAI: true };
    }

    const options = currentStep.options as FlowStepOptions | null;
    const documentTypes = options?.documentTypes || [];

    if (documentTypes.length === 0) {
      console.log(`[WhatsApp Flow] No document types configured for upload step`);
      return { handled: false, shouldFallbackToAI: true };
    }

    const lockKey = `${businessAccountId}:${senderPhone}`;

    this.cancelUploadDebounce(lockKey);

    if (this.shouldSendAck(lockKey)) {
      this.sendUploadAcknowledgment(businessAccountId, senderPhone, session.id).catch(err =>
        console.error("[WhatsApp Flow] Ack message error:", err)
      );
    }

    const pendingCount = (this.pendingUploadCount.get(lockKey) || 0) + 1;
    this.pendingUploadCount.set(lockKey, pendingCount);
    console.log(`[WhatsApp Flow] Queued upload #${pendingCount} for ${senderPhone}`);

    const decrementPending = () => {
      const current = this.pendingUploadCount.get(lockKey) || 1;
      const remaining = current - 1;
      if (remaining <= 0) {
        this.pendingUploadCount.delete(lockKey);
        this.uploadAckSent.delete(lockKey);
      } else {
        this.pendingUploadCount.set(lockKey, remaining);
      }
      console.log(`[WhatsApp Flow] Decremented pending count for ${senderPhone}: ${current} -> ${remaining}`);
    };

    return this.withUploadLock(lockKey, async () => {
      console.log(`[WhatsApp Flow] Acquired upload lock for ${senderPhone}`);

      const freshSession = await this.getActiveSession(businessAccountId, senderPhone);
      if (!freshSession) {
        decrementPending();
        return { handled: false, shouldFallbackToAI: true };
      }
      const freshStep = steps.find((s) => s.stepKey === freshSession.currentStepKey);
      if (!freshStep || freshStep.type !== "upload") {
        console.log(`[WhatsApp Flow] Step changed while queued, current step is no longer upload`);
        decrementPending();
        return { handled: false, shouldFallbackToAI: true };
      }

      const { documentIdentificationService } = await import("./documentIdentificationService");
      const isPdf = this.isPdfFile(imageUrl) || (filename && filename.toLowerCase().endsWith('.pdf'));

      const stepOptions = freshStep.options as FlowStepOptions | null;
      const stepDocTypes = stepOptions?.documentTypes || [];
      const freshCollected = (freshSession.collectedData as Record<string, any>) || {};
      const collectedDocKeys = Object.keys(freshCollected._collectedDocuments || {});
      const allMissingDocTypes = stepDocTypes.map((d: any) => d.docType).filter((dt: string) => !collectedDocKeys.includes(dt));
      const mandatoryMissing = stepDocTypes.filter((d: any) => d.isMandatory && !collectedDocKeys.includes(d.docType)).map((d: any) => d.docType);
      const isBankStatementExpected = (mandatoryMissing.length === 1 && mandatoryMissing[0] === 'bank_statement')
        || (allMissingDocTypes.length === 1 && allMissingDocTypes[0] === 'bank_statement');

      if (isBankStatementExpected && !isPdf) {
        console.log(`[WhatsApp Flow] Bank statement expected — skipping AI identification, storing directly as bank_statement`);
        const syntheticResult = {
          documentType: 'bank_statement',
          confidence: 1.0,
          extractedData: {},
          isValid: true,
          validationNotes: 'Accepted as bank statement (user upload, AI skipped)',
        };
        const latestBsSession = await this.getActiveSession(businessAccountId, senderPhone);
        const bsSession = latestBsSession || freshSession;
        const bsData = (bsSession.collectedData as Record<string, any>) || {};
        return this.handleDocumentResultBatched(bsSession, activeFlow.id, syntheticResult, bsData, lockKey, businessAccountId, senderPhone, imageUrl);
      }

      if (isPdf) {
        console.log(`[WhatsApp Flow] Detected PDF upload, attempting text extraction`);
        const pdfStartTime = Date.now();
        const pdfBuffer = preDownloadedBuffer || await this.downloadFile(imageUrl);
        if (!pdfBuffer) {
          decrementPending();
          return {
            handled: true,
            response: {
              type: "text",
              text: "Sorry, the document could not be downloaded. Please try uploading again.",
            },
            sessionId: freshSession.id,
          };
        }

        if (isBankStatementExpected) {
          console.log(`[WhatsApp Flow] Bank statement PDF expected — checking for password only, skipping AI identification`);
          const pdfResult = await documentIdentificationService.extractTextFromPdf(pdfBuffer);
          if (!pdfResult.success && pdfResult.isPasswordProtected) {
            const latestPdfSession = await this.getActiveSession(businessAccountId, senderPhone);
            const collectedData = (latestPdfSession?.collectedData as Record<string, any>) || {};
            collectedData._pendingPdfUrl = imageUrl;
            collectedData._pendingPdfFilename = filename;
            collectedData._pdfPasswordAttempts = 0;
            collectedData._pendingBankStatement = true;
            const sessionId = latestPdfSession?.id || freshSession.id;
            await this.updateSessionData(sessionId, collectedData);
            this.pendingPdfPasswordKeys.add(lockKey);
            decrementPending();
            console.log(`[WhatsApp Flow] Bank statement PDF is password protected — asking for password`);
            return {
              handled: true,
              response: {
                type: "buttons",
                text: "This PDF is password protected. Please type the password for this document, or tap Skip to continue without it.",
                buttons: [{ id: "skip_pdf_password", title: "Skip" }],
              },
              sessionId,
            };
          }
          const syntheticResult = {
            documentType: 'bank_statement',
            confidence: 1.0,
            extractedData: {},
            isValid: true,
            validationNotes: 'Accepted as bank statement (user upload, AI skipped)',
          };
          console.log(`[WhatsApp Flow] [Timing] Bank statement PDF stored directly: ${Date.now() - pdfStartTime}ms`);
          const latestBsSession = await this.getActiveSession(businessAccountId, senderPhone);
          const bsSession = latestBsSession || freshSession;
          const bsData = (bsSession.collectedData as Record<string, any>) || {};
          return this.handleDocumentResultBatched(bsSession, activeFlow.id, syntheticResult, bsData, lockKey, businessAccountId, senderPhone, imageUrl);
        }

        const pdfResult = await documentIdentificationService.extractTextFromPdf(pdfBuffer);

        if (!pdfResult.success) {
          if (pdfResult.isPasswordProtected) {
            const latestPdfSession = await this.getActiveSession(businessAccountId, senderPhone);
            const collectedData = (latestPdfSession?.collectedData as Record<string, any>) || {};
            collectedData._pendingPdfUrl = imageUrl;
            collectedData._pendingPdfFilename = filename;
            collectedData._pdfPasswordAttempts = 0;
            const sessionId = latestPdfSession?.id || freshSession.id;
            await this.updateSessionData(sessionId, collectedData);
            this.pendingPdfPasswordKeys.add(lockKey);

            const stepOptions = freshStep.options as FlowStepOptions | null;
            const stepDocTypes = stepOptions?.documentTypes || [];
            const stepMandatory = stepDocTypes.filter((d: any) => d.isMandatory).map((d: any) => d.docType);
            const stepCollected = Object.keys(collectedData._collectedDocuments || {});
            const stepMissing = stepMandatory.filter((d: string) => !stepCollected.includes(d));
            console.log(`[WhatsApp Flow] PDF password check — mandatory: [${stepMandatory.join(',')}], collected: [${stepCollected.join(',')}], missing: [${stepMissing.join(',')}]`);

            decrementPending();

            if (stepMissing.length > 0) {
              console.log(`[WhatsApp Flow] PDF password protected with ${stepMissing.length} mandatory docs still missing — asking for password first before continuing`);
            }

            return {
              handled: true,
              response: {
                type: "buttons",
                text: "This PDF is password protected. Please type the password for this document, or tap Skip to continue without it.",
                buttons: [{ id: "skip_pdf_password", title: "Skip" }],
              },
              sessionId,
            };
          }
          if (pdfResult.isScannedDocument) {
            console.log(`[WhatsApp Flow] Scanned PDF detected, falling back to vision AI for page-by-page analysis`);
            try {
              const visionResults = await documentIdentificationService.identifyDocumentFromPdfImages(businessAccountId, pdfBuffer);
              const validResults = visionResults.filter(r => r.documentType !== 'unknown');
              console.log(`[WhatsApp Flow] [Timing] PDF total processing: ${Date.now() - pdfStartTime}ms (scanned path, ${validResults.length} docs found)`);

              if (validResults.length === 0) {
                decrementPending();
                return {
                  handled: true,
                  response: {
                    type: "text",
                    text: "Could not identify any documents in this PDF. Please upload clear photos of each document separately.",
                  },
                  sessionId: freshSession.id,
                };
              }

              const latestVisionSession = await this.getActiveSession(businessAccountId, senderPhone);
              const visionSession = latestVisionSession || freshSession;
              let lastResult: ProcessResult | null = null;
              for (const vResult of validResults) {
                const vCollectedData = (visionSession.collectedData as Record<string, any>) || {};
                lastResult = await this.handleDocumentResultBatched(visionSession, activeFlow.id, vResult, vCollectedData, lockKey, businessAccountId, senderPhone, imageUrl);
              }
              return lastResult!;
            } catch (visionError: any) {
              console.error('[WhatsApp Flow] Vision fallback for scanned PDF failed:', visionError.message);
              decrementPending();
              return {
                handled: true,
                response: {
                  type: "text",
                  text: "Could not process this PDF. Please upload clear photos of each document separately.",
                },
                sessionId: freshSession.id,
              };
            }
          }

          decrementPending();
          return {
            handled: true,
            response: {
              type: "text",
              text: pdfResult.error || "Could not read this PDF. Please upload a photo of the document instead.",
            },
            sessionId: freshSession.id,
          };
        }

        let result = await documentIdentificationService.identifyDocumentFromText(businessAccountId, pdfResult.text!);

        if ((result.documentType === 'unknown' || (result.confidence !== undefined && result.confidence < 0.3)) && pdfBuffer) {
          console.log(`[WhatsApp Flow] Text-based PDF identification returned ${result.documentType} (confidence: ${result.confidence}), falling back to vision AI`);
          try {
            const visionResults = await documentIdentificationService.identifyDocumentFromPdfImages(businessAccountId, pdfBuffer);
            const validResults = visionResults.filter(r => r.documentType !== 'unknown');
            console.log(`[WhatsApp Flow] [Timing] PDF total processing: ${Date.now() - pdfStartTime}ms (text-unknown fallback, ${validResults.length} docs found)`);
            if (validResults.length > 0) {
              const latestVisionSession = await this.getActiveSession(businessAccountId, senderPhone);
              const visionSession = latestVisionSession || freshSession;
              let lastResult: ProcessResult | null = null;
              for (const vResult of validResults) {
                const vCollectedData = (visionSession.collectedData as Record<string, any>) || {};
                lastResult = await this.handleDocumentResultBatched(visionSession, activeFlow.id, vResult, vCollectedData, lockKey, businessAccountId, senderPhone, imageUrl);
              }
              return lastResult!;
            }
          } catch (visionError: any) {
            console.error('[WhatsApp Flow] Vision fallback after text-unknown failed:', visionError.message);
          }
        }

        console.log(`[WhatsApp Flow] [Timing] PDF total processing: ${Date.now() - pdfStartTime}ms (text-based identification: ${result.documentType})`);
        const latestPdfSession2 = await this.getActiveSession(businessAccountId, senderPhone);
        const pdfSession = latestPdfSession2 || freshSession;
        const collectedData = (pdfSession.collectedData as Record<string, any>) || {};
        return this.handleDocumentResultBatched(pdfSession, activeFlow.id, result, collectedData, lockKey, businessAccountId, senderPhone, imageUrl);
      }

      let imageBuffer: Buffer | undefined = preDownloadedBuffer;
      if (!imageBuffer) {
        imageBuffer = (await this.downloadFile(imageUrl)) || undefined;
      }

      if (!imageBuffer) {
        decrementPending();
        return {
          handled: true,
          response: {
            type: "text",
            text: "Could not process the image. The file may have expired or failed to load. Please upload again.",
          },
          sessionId: freshSession.id,
        };
      }

      const base64Image = imageBuffer.toString('base64');
      const mimeType = this.guessMimeType(imageUrl, filename);
      const dataUrl = `data:${mimeType};base64,${base64Image}`;

      let result;
      try {
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Document identification timed out after 45 seconds')), 45000)
        );
        result = await Promise.race([
          documentIdentificationService.identifyDocument(businessAccountId, dataUrl),
          timeoutPromise,
        ]);
      } catch (error) {
        console.error("[WhatsApp Flow] Document identification failed:", error);
        decrementPending();
        return {
          handled: true,
          response: {
            type: "text",
            text: "Sorry, I couldn't process that image. Please try uploading again.",
          },
          sessionId: freshSession.id,
        };
      }

      const latestImgSession = await this.getActiveSession(businessAccountId, senderPhone);
      const imgSession = latestImgSession || freshSession;
      const collectedData = (imgSession.collectedData as Record<string, any>) || {};
      return this.handleDocumentResultBatched(imgSession, activeFlow.id, result, collectedData, lockKey, businessAccountId, senderPhone, imageUrl);
    });
  }

  private guessMimeType(url: string, filename?: string): string {
    const name = (filename || url).toLowerCase();
    if (name.endsWith('.png')) return 'image/png';
    if (name.endsWith('.gif')) return 'image/gif';
    if (name.endsWith('.webp')) return 'image/webp';
    return 'image/jpeg';
  }

  private async handleDocumentResultBatched(
    session: any,
    flowId: string,
    result: any,
    collectedData: Record<string, any>,
    lockKey: string,
    businessAccountId: string,
    senderPhone: string,
    sourceMediaUrl?: string
  ): Promise<ProcessResult> {
    const immediateResult = await this.handleDocumentResult(session, flowId, result, collectedData, sourceMediaUrl);

    const remaining = (this.pendingUploadCount.get(lockKey) || 1) - 1;
    this.pendingUploadCount.set(lockKey, remaining);
    console.log(`[WhatsApp Flow] Processed upload for ${senderPhone}, ${remaining} more pending`);

    if (!immediateResult.handled || !immediateResult.response) {
      if (remaining === 0) {
        this.pendingUploadCount.delete(lockKey);
        this.uploadAckSent.delete(lockKey);
      }
      return immediateResult;
    }

    if (immediateResult.flowCompleted) {
      this.pendingUploadCount.delete(lockKey);
      this.uploadAckSent.delete(lockKey);
      return immediateResult;
    }

    const freshSessionAfterDoc = await this.getActiveSession(businessAccountId, senderPhone);
    if (freshSessionAfterDoc && freshSessionAfterDoc.currentStepKey !== session.currentStepKey) {
      console.log(`[WhatsApp Flow] Step advanced from ${session.currentStepKey} to ${freshSessionAfterDoc.currentStepKey} after processing upload — sending response immediately (not suppressing)`);
      this.pendingUploadCount.delete(lockKey);
      this.uploadAckSent.delete(lockKey);
      this.cancelUploadDebounce(lockKey);
      return immediateResult;
    }

    if (remaining > 0) {
      console.log(`[WhatsApp Flow] Suppressing intermediate response for ${senderPhone}, waiting for ${remaining} more uploads`);
      return { handled: true, sessionId: session.id };
    }

    console.log(`[WhatsApp Flow] No more queued uploads for ${senderPhone}, starting ${this.UPLOAD_DEBOUNCE_MS}ms debounce wait for late arrivals`);
    const wasCancelled = await this.waitForMoreUploads(lockKey);

    if (wasCancelled) {
      console.log(`[WhatsApp Flow] Debounce cancelled for ${senderPhone} - new upload arrived, deferring response`);
      return { handled: true, sessionId: session.id };
    }

    console.log(`[WhatsApp Flow] Debounce complete for ${senderPhone}, sending consolidated response`);

    this.pendingUploadCount.delete(lockKey);
    this.uploadAckSent.delete(lockKey);

    const latestSession = await this.getActiveSession(businessAccountId, senderPhone);
    if (!latestSession) {
      return immediateResult;
    }

    const latestData = (latestSession.collectedData as Record<string, any>) || {};
    const latestCollectedDocs = latestData._collectedDocuments || {};
    const batchRejected = latestData._batchRejectedDocs || {};
    const batchRejectedTypes = Object.keys(batchRejected);
    if (batchRejectedTypes.length > 0) {
      delete latestData._batchRejectedDocs;
      await this.updateSessionData(latestSession.id, latestData);
    }
    const steps = await this.getFlowSteps(flowId);
    const currentStep = steps.find((s) => s.stepKey === latestSession.currentStepKey);

    if (!currentStep || currentStep.type !== "upload") {
      return immediateResult;
    }

    const options = currentStep.options as FlowStepOptions | null;
    const documentTypes = options?.documentTypes || [];
    const mandatoryDocs = documentTypes.filter((d: any) => d.isMandatory).map((d: any) => d.docType);
    const collectedDocTypes = Object.keys(latestCollectedDocs);
    const missingMandatory = mandatoryDocs.filter((d: string) => !collectedDocTypes.includes(d));

    const receivedNames = collectedDocTypes
      .map((docType: string) => {
        const docConfig = documentTypes.find((d: any) => d.docType === docType);
        return docConfig?.label || docType.replace(/_/g, " ").toUpperCase();
      })
      .join(", ");

    if (missingMandatory.length === 0) {
      if (latestData._pendingPdfUrl) {
        console.log(`[WhatsApp Flow] All mandatory docs collected — now prompting for PDF password`);
        let promptText = '';
        if (receivedNames) {
          promptText = `${receivedNames} received! `;
        }
        promptText += "This PDF is password protected. Please type the password for this document, or tap Skip to continue without it.";
        return {
          handled: true,
          response: {
            type: "buttons",
            text: promptText,
            buttons: [{ id: "skip_pdf_password", title: "Skip" }],
          },
          collectedData: latestData,
          sessionId: latestSession.id,
        };
      }

      const nextStepKey = currentStep.defaultNextStep || this.getNextStepKey(currentStep.stepKey, steps);

      const confirmationPrefix = receivedNames ? `${receivedNames} received!\n\n` : '';

      if (nextStepKey) {
        await this.updateSessionStep(latestSession.id, nextStepKey);
        const nextStep = steps.find((s) => s.stepKey === nextStepKey);
        if (nextStep) {
          const nextResponse = this.buildStepResponse(nextStep);
          if (nextResponse && confirmationPrefix && nextResponse.text) {
            nextResponse.text = confirmationPrefix + nextResponse.text;
          }
          return {
            handled: true,
            response: nextResponse,
            collectedData: latestData,
            sessionId: latestSession.id,
          };
        }
      }
      return {
        handled: true,
        response: { type: "text", text: confirmationPrefix + "Thank you! All documents have been received." },
        flowCompleted: true,
        collectedData: latestData,
        sessionId: latestSession.id,
      };
    }

    const hasPendingPdfInMemory = this.pendingPdfPasswordKeys.has(lockKey);
    if (latestData._pendingPdfUrl || hasPendingPdfInMemory) {
      console.log(`[WhatsApp Flow] Mandatory docs still missing but PDF password pending (db: ${!!latestData._pendingPdfUrl}, mem: ${hasPendingPdfInMemory}) — suppressing re-upload prompt, just confirming received docs`);
      if (receivedNames) {
        return {
          handled: true,
          response: {
            type: "text",
            text: `${receivedNames} received!`,
          },
          collectedData: latestData,
          sessionId: latestSession.id,
        };
      }
      return { handled: true, sessionId: latestSession.id };
    }

    const missingLabels = documentTypes
      .filter((d: any) => missingMandatory.includes(d.docType))
      .map((d: any) => d.label);

    let responseText = '';
    if (receivedNames) {
      responseText = `${receivedNames} received!`;
    }
    if (batchRejectedTypes.length > 0) {
      const rejectedLabels = batchRejectedTypes.map(dt => {
        const info = batchRejected[dt];
        return `${info.docLabel} (${info.maskedNum})`;
      });
      responseText += `${responseText ? ' ' : ''}${rejectedLabels.join(", ")} already submitted recently.`;
    }
    if (missingLabels.length > 0) {
      responseText += `${responseText ? ' ' : ''}Please upload a different: ${missingLabels.join(", ")}`;
    }

    return {
      handled: true,
      response: {
        type: "text",
        text: responseText,
      },
      collectedData: latestData,
      sessionId: latestSession.id,
    };
  }

  private async handleDocumentResult(
    session: any,
    flowId: string,
    result: any,
    collectedData: Record<string, any>,
    sourceMediaUrl?: string
  ): Promise<ProcessResult> {
    const { documentIdentificationService } = await import("./documentIdentificationService");
    const steps = await this.getFlowSteps(flowId);
    const currentStep = steps.find((s) => s.stepKey === session.currentStepKey);
    if (!currentStep) {
      return { handled: false, shouldFallbackToAI: true };
    }

    const options = currentStep.options as FlowStepOptions | null;
    const documentTypes = options?.documentTypes || [];

    if (!result || result.documentType === "unknown") {
      const collectedDocKeys = Object.keys(collectedData._collectedDocuments || {});
      const remainingDocTypes = documentTypes.filter((d: any) => !collectedDocKeys.includes(d.docType));
      const labelsForPrompt = remainingDocTypes.length > 0
        ? remainingDocTypes.map((d: any) => d.label).filter(Boolean)
        : documentTypes.map((d: any) => d.label).filter(Boolean);
      const labelsText = labelsForPrompt.length > 0 ? labelsForPrompt.join(", ") : "the required document";
      const notes = result?.validationNotes;
      let rejectionText: string;
      if (notes && notes.length > 0) {
        rejectionText = `${notes}. Please upload a clear photo of: ${labelsText}`;
      } else {
        rejectionText = `This doesn't appear to be a ${labelsText}. Please upload a clear photo of the required document.`;
      }
      return {
        handled: true,
        response: { type: "text", text: rejectionText },
        sessionId: session.id,
      };
    }

    const expectedTypes = documentTypes.map((d: any) => d.docType);
    const { matches, matchedType } = await documentIdentificationService.validateDocumentType(result, expectedTypes);

    const collectedDocs = collectedData._collectedDocuments || {};

    if (matches && matchedType) {
      const docNumber = result.extractedData?.documentNumber;
      const isPanOrAadhaar = ['pan', 'pan_card', 'aadhaar', 'aadhaar_card'].includes(matchedType);
      if (docNumber && isPanOrAadhaar) {
        const sessionData = await db
          .select({ businessAccountId: whatsappFlowSessions.businessAccountId })
          .from(whatsappFlowSessions)
          .where(eq(whatsappFlowSessions.id, session.id))
          .limit(1);

        if (sessionData.length > 0) {
          const { businessAccountId } = sessionData[0];

          const [cooldownRow] = await db
            .select({ newApplicationCooldownDays: whatsappSettings.newApplicationCooldownDays })
            .from(whatsappSettings)
            .where(eq(whatsappSettings.businessAccountId, businessAccountId))
            .limit(1);
          const cooldownDays = cooldownRow?.newApplicationCooldownDays ?? 7;
          const cutoffDate = new Date(Date.now() - cooldownDays * 24 * 60 * 60 * 1000);

          const recentLeads = await db
            .select()
            .from(whatsappLeads)
            .where(
              and(
                eq(whatsappLeads.businessAccountId, businessAccountId),
                ne(whatsappLeads.status, 'message_only'),
                gte(whatsappLeads.createdAt, cutoffDate)
              )
            );

          const normalizeDocNum = (num: string) => num.replace(/\s+/g, '').toUpperCase();
          const normalizedDocNumber = normalizeDocNum(docNumber);

          const duplicateDoc = recentLeads.find(lead => {
            if (lead.flowSessionId === session.id) return false;
            const ed = (lead.extractedData as Record<string, any>) || {};

            const flatValue = ed[matchedType] || ed[matchedType.replace('_card', '')];
            if (flatValue && typeof flatValue === 'string' && normalizeDocNum(flatValue) === normalizedDocNumber) return true;

            const docs = ed._documents || ed._collectedDocuments || {};
            const existingDoc = docs[matchedType] || docs[matchedType.replace('_card', '')];
            if (!existingDoc) return false;
            const primaryNumber = existingDoc.extractedData?.documentNumber;
            if (primaryNumber && normalizeDocNum(primaryNumber) === normalizedDocNumber) return true;
            const additionalPhotos = existingDoc.additionalPhotos || [];
            return additionalPhotos.some((p: any) => p.extractedData?.documentNumber && normalizeDocNum(p.extractedData.documentNumber) === normalizedDocNumber);
          });

          if (duplicateDoc) {
            const docLabel = matchedType.includes('pan') ? 'PAN' : 'Aadhaar';
            const maskedNum = docNumber.length > 4 ? '****' + docNumber.slice(-4) : docNumber;
            console.log(`[WhatsApp Flow] Duplicate ${docLabel} detected: ${maskedNum} already submitted by lead ${duplicateDoc.id}`);
            if (!collectedData._batchRejectedDocs) collectedData._batchRejectedDocs = {};
            collectedData._batchRejectedDocs[matchedType] = { docLabel, maskedNum };
            await this.updateSessionData(session.id, collectedData);
            return {
              handled: true,
              rejectedDuplicate: true,
              response: {
                type: "text",
                text: `This ${docLabel} (${maskedNum}) has already been submitted recently. Please upload a different ${docLabel} document.`
              },
              sessionId: session.id,
            };
          }
        }
      }

      const docEntry: Record<string, any> = {
        documentType: result.documentType,
        confidence: result.confidence,
        extractedData: result.extractedData,
        isValid: result.isValid,
        uploadedAt: new Date().toISOString(),
        side: result.side || 'front',
      };
      if (sourceMediaUrl) {
        docEntry.sourceMediaUrl = sourceMediaUrl;
      }

      const existingDoc = collectedDocs[matchedType];
      if (existingDoc) {
        const existingNumber = existingDoc.extractedData?.documentNumber;
        const newNumber = result.extractedData?.documentNumber;
        const isSameDocument = !existingNumber || !newNumber || existingNumber === newNumber;

        if (isSameDocument) {
          const existingSide = existingDoc.side || 'front';
          const newSide = result.side || 'front';
          if (existingSide !== newSide) {
            const existingAdditional = existingDoc.additionalPhotos || [];
            const sameSideIndex = existingAdditional.findIndex((p: any) => (p.side || 'front') === newSide);
            docEntry.side = newSide;
            if (sameSideIndex >= 0) {
              existingAdditional[sameSideIndex] = docEntry;
              console.log(`[WhatsApp Flow] Overwrote existing ${newSide} side photo for ${matchedType}`);
            } else {
              existingAdditional.push(docEntry);
              console.log(`[WhatsApp Flow] Appended ${newSide} side photo to existing ${matchedType} (now ${1 + existingAdditional.length} photos)`);
            }
            existingDoc.additionalPhotos = existingAdditional;
            existingDoc.extractedData = { ...existingDoc.extractedData, ...result.extractedData };
          } else {
            console.log(`[WhatsApp Flow] Same side (${newSide}) re-uploaded for ${matchedType} — overwriting`);
            docEntry.side = newSide;
            docEntry.extractedData = { ...existingDoc.extractedData, ...result.extractedData };
            docEntry.additionalPhotos = existingDoc.additionalPhotos || [];
            collectedDocs[matchedType] = docEntry;
          }
        } else {
          const docLabel = isPanOrAadhaar ? (matchedType.includes('pan') ? 'PAN' : 'Aadhaar') : matchedType;
          console.log(`[WhatsApp Flow] Different ${docLabel} number uploaded — existing: ${existingNumber}, new: ${newNumber}. Replacing.`);
          collectedDocs[matchedType] = docEntry;
        }
      } else {
        docEntry.side = result.side || 'front';
        collectedDocs[matchedType] = docEntry;
      }

      collectedData._collectedDocuments = collectedDocs;
      await this.updateSessionData(session.id, collectedData);

      const mandatoryDocs = documentTypes.filter((d: any) => d.isMandatory).map((d: any) => d.docType);
      const collectedDocTypes = Object.keys(collectedDocs);
      const missingMandatory = mandatoryDocs.filter((d: string) => !collectedDocTypes.includes(d));

      if (missingMandatory.length === 0) {
        if (collectedData._pendingPdfUrl) {
          console.log(`[WhatsApp Flow] All mandatory docs collected — now prompting for PDF password`);
          const docLabel = result.documentType?.replace(/_/g, " ").toUpperCase() || 'Document';
          return {
            handled: true,
            response: {
              type: "buttons",
              text: `${docLabel} received! This PDF is password protected. Please type the password for this document, or tap Skip to continue without it.`,
              buttons: [{ id: "skip_pdf_password", title: "Skip" }],
            },
            collectedData,
            sessionId: session.id,
          };
        }

        const nextStepKey = currentStep.defaultNextStep || this.getNextStepKey(currentStep.stepKey, steps);

        const allReceivedLabels = Object.keys(collectedDocs)
          .map((dt: string) => {
            const cfg = documentTypes.find((d: any) => d.docType === dt);
            return cfg?.label || dt.replace(/_/g, ' ');
          })
          .map((l: string) => l.charAt(0).toUpperCase() + l.slice(1));
        const receivedConfirmation = allReceivedLabels.length > 0
          ? allReceivedLabels.join(', ') + ' received!\n\n'
          : '';

        if (nextStepKey) {
          await this.updateSessionStep(session.id, nextStepKey);
          const nextStep = steps.find((s) => s.stepKey === nextStepKey);
          if (nextStep) {
            const nextResponse = this.buildStepResponse(nextStep);
            if (nextResponse && receivedConfirmation && nextResponse.text) {
              nextResponse.text = receivedConfirmation + nextResponse.text;
            }
            return {
              handled: true,
              response: nextResponse,
              collectedData,
              sessionId: session.id,
            };
          }
        }

        return {
          handled: true,
          response: { type: "text", text: receivedConfirmation + "Thank you! All documents have been received." },
          flowCompleted: true,
          collectedData,
          sessionId: session.id,
        };
      } else {
        const missingLabels = documentTypes
          .filter((d: any) => missingMandatory.includes(d.docType))
          .map((d: any) => d.label);
        
        return {
          handled: true,
          response: {
            type: "text",
            text: `${result.documentType.replace(/_/g, " ").toUpperCase()} received! Please also upload: ${missingLabels.join(", ")}`,
          },
          collectedData,
          sessionId: session.id,
        };
      }
    } else {
      const collectedDocTypes = Object.keys(collectedDocs);
      const remainingDocs = documentTypes.filter((d: any) => !collectedDocTypes.includes(d.docType));
      const expectedLabels = remainingDocs.length > 0
        ? remainingDocs.map((d: any) => d.label).filter(Boolean)
        : documentTypes.map((d: any) => d.label).filter(Boolean);
      const detectedName = result.documentType.replace(/_/g, " ");
      const expectedText = expectedLabels.length > 0
        ? expectedLabels.join(" or ")
        : "the required document";
      return {
        handled: true,
        response: {
          type: "text",
          text: `This looks like a ${detectedName}, but I need ${expectedText}. Please upload the correct document.`,
        },
        sessionId: session.id,
      };
    }
  }

  private getNextStepKey(currentStepKey: string, steps: WhatsappFlowStep[]): string | null {
    const currentIndex = steps.findIndex(s => s.stepKey === currentStepKey);
    if (currentIndex >= 0) {
      for (let i = currentIndex + 1; i < steps.length; i++) {
        if (!(steps[i] as any).paused) {
          return steps[i].stepKey;
        }
      }
    }
    return null;
  }

  private getFirstActiveStep(steps: WhatsappFlowStep[]): WhatsappFlowStep | null {
    return steps.find(s => !(s as any).paused) || null;
  }

  async updateSessionData(sessionId: string, collectedData: Record<string, any>): Promise<void> {
    await db
      .update(whatsappFlowSessions)
      .set({ collectedData, lastMessageAt: new Date() })
      .where(eq(whatsappFlowSessions.id, sessionId));
  }

  private async updateSessionStep(sessionId: string, stepKey: string): Promise<void> {
    await db
      .update(whatsappFlowSessions)
      .set({ currentStepKey: stepKey, lastMessageAt: new Date() })
      .where(eq(whatsappFlowSessions.id, sessionId));
  }

  private recoveryInterval: NodeJS.Timeout | null = null;
  private readonly RECOVERY_INTERVAL_MS = 3 * 60 * 1000;
  private readonly STUCK_THRESHOLD_MS = 3 * 60 * 1000;

  startStuckJourneyRecovery(): void {
    if (this.recoveryInterval) return;
    this.recoveryInterval = setInterval(() => {
      this.checkAndRecoverStuckSessions().catch(err => {
        console.error("[FlowRecovery] Error in stuck journey recovery:", err);
      });
    }, this.RECOVERY_INTERVAL_MS);
    console.log("[FlowRecovery] Stuck journey recovery job started (every 3 minutes)");
  }

  private async checkAndRecoverStuckSessions(): Promise<void> {
    const stuckThreshold = new Date(Date.now() - this.STUCK_THRESHOLD_MS);
    const stuckSessions = await db
      .select()
      .from(whatsappFlowSessions)
      .where(
        and(
          eq(whatsappFlowSessions.status, "active"),
          sql`${whatsappFlowSessions.lastMessageAt} < ${stuckThreshold}`
        )
      );

    if (stuckSessions.length === 0) return;

    for (const session of stuckSessions) {
      try {
        await this.recoverStuckSession(session);
      } catch (err) {
        console.error(`[FlowRecovery] Failed to recover session ${session.id}:`, err);
      }
    }
  }

  private async recoverStuckSession(session: WhatsappFlowSession): Promise<void> {
    if (this.isUpdateFlowStep(session.currentStepKey)) {
      console.log(`[FlowRecovery] Skipping update flow session ${session.id} (step: ${session.currentStepKey})`);
      return;
    }
    const collectedData = (session.collectedData as Record<string, any>) || {};

    if (collectedData._recoveryReminderSent) {
      console.log(`[FlowRecovery] Skipping session ${session.id} — reminder already sent`);
      return;
    }

    const hasPendingPdf = !!collectedData._pendingPdfUrl;
    const collectedDocs = collectedData._collectedDocuments || {};
    const collectedDocKeys = Object.keys(collectedDocs);

    const flow = await this.getActiveFlow(session.businessAccountId);
    if (!flow) return;

    const steps = await this.getFlowSteps(flow.id);
    const currentStep = steps.find(s => s.stepKey === session.currentStepKey);
    if (!currentStep || currentStep.type !== "upload") return;

    const options = currentStep.options as FlowStepOptions | null;
    const documentTypes = options?.documentTypes || [];
    const mandatoryDocs = documentTypes.filter((d: any) => d.isMandatory).map((d: any) => d.docType);
    const missingMandatory = mandatoryDocs.filter((d: string) => !collectedDocKeys.includes(d));

    if (collectedDocKeys.length === 0) return;

    const hasPendingUploads = this.pendingUploadCount.has(`${session.businessAccountId}:${session.senderPhone}`);
    if (hasPendingUploads) return;

    console.log(`[FlowRecovery] Detected stuck upload session ${session.id} for ${session.senderPhone} — collected: [${collectedDocKeys.join(',')}], missing: [${missingMandatory.join(',')}], pendingPdf: ${hasPendingPdf}`);

    const { whatsappService } = await import("./whatsappService");
    const settings = await whatsappService.getSettings(session.businessAccountId);
    if (!settings?.msg91AuthKey || !settings?.msg91IntegratedNumberId) return;
    const { whatsappAutoReplyService } = await import("./whatsappAutoReplyService");

    if (missingMandatory.length === 0) {
      if (hasPendingPdf) {
        console.log(`[FlowRecovery] All mandatory docs present, prompting for PDF password`);
        await whatsappAutoReplyService.sendFlowResponse(
          settings,
          session.senderPhone,
          {
            type: "buttons",
            text: "This PDF is password protected. Please type the password for this document, or tap Skip to continue without it.",
            buttons: [{ id: "skip_pdf_password", title: "Skip" }],
          },
          session.id
        );
        await this.updateSessionData(session.id, collectedData);
      } else {
        console.log(`[FlowRecovery] All mandatory docs present, advancing to next step`);
        const nextStepKey = currentStep.defaultNextStep || this.getNextStepKey(currentStep.stepKey, steps);
        if (nextStepKey) {
          await this.updateSessionStep(session.id, nextStepKey);
          const nextStep = steps.find(s => s.stepKey === nextStepKey);
          if (nextStep) {
            const stepResponse = this.buildStepResponse(nextStep);
            if (stepResponse) {
              await whatsappAutoReplyService.sendFlowResponse(
                settings,
                session.senderPhone,
                stepResponse,
                session.id
              );
            }
          }
        } else {
          await db
            .update(whatsappFlowSessions)
            .set({ status: "completed" })
            .where(eq(whatsappFlowSessions.id, session.id));
          await whatsappAutoReplyService.sendFlowResponse(
            settings,
            session.senderPhone,
            { type: "text", text: "Thank you! All documents have been received." },
            session.id
          );
        }
      }
    } else {
      if (hasPendingPdf) {
        const receivedNames = collectedDocKeys
          .map(docType => {
            const docConfig = documentTypes.find((d: any) => d.docType === docType);
            return docConfig?.label || docType.replace(/_/g, " ");
          })
          .join(", ");
        console.log(`[FlowRecovery] Still missing docs but has pending PDF — prompting for password`);
        let promptText = '';
        if (receivedNames) {
          promptText = `${receivedNames} received! `;
        }
        promptText += "This PDF is password protected. Please type the password for this document, or tap Skip to continue without it.";
        await whatsappAutoReplyService.sendFlowResponse(
          settings,
          session.senderPhone,
          {
            type: "buttons",
            text: promptText,
            buttons: [{ id: "skip_pdf_password", title: "Skip" }],
          },
          session.id
        );
        await this.updateSessionData(session.id, collectedData);
      } else {
        const missingLabels = missingMandatory.map(d => {
          const docConfig = documentTypes.find((dt: any) => dt.docType === d);
          return docConfig?.label || d.replace(/_/g, " ");
        }).join(", ");
        console.log(`[FlowRecovery] Missing mandatory docs: ${missingLabels} — prompting user (one-time reminder)`);
        await whatsappAutoReplyService.sendFlowResponse(
          settings,
          session.senderPhone,
          { type: "text", text: `We're still waiting for: ${missingLabels}. Please upload the remaining documents.` },
          session.id
        );
        collectedData._recoveryReminderSent = true;
        await this.updateSessionData(session.id, collectedData);
      }
    }
  }
}

export const whatsappFlowService = new WhatsappFlowService();
whatsappFlowService.startStuckJourneyRecovery();
