import { db } from "../db";
import { instagramSettings, instagramMessages, instagramLeads, businessAccounts, widgetSettings } from "@shared/schema";
import { eq, and, desc, sql } from "drizzle-orm";
import { vectorSearchService } from "./vectorSearchService";
import { faqEmbeddingService } from "./faqEmbeddingService";
import { businessContextCache, BusinessContextCache } from "./businessContextCache";
import { instagramService } from "./instagramService";
import OpenAI from "openai";

interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: Date;
}

interface LeadField {
  id: string;
  enabled: boolean;
  required: boolean;
  priority: number;
  captureStrategy: 'start' | 'end' | 'smart' | 'custom' | 'intent' | 'keyword';
  customAskAfter?: number;
  intentIntensity?: 'low' | 'medium' | 'high';
  captureKeywords?: string[];
  digitCount?: number;
}

interface LeadTrainingConfig {
  fields: LeadField[];
  captureStrategy: string;
}

interface CollectedContactInfo {
  mobile?: string;
  phone?: string;
  email?: string;
  name?: string;
  whatsapp?: string;
}

function getFieldDisplayName(fieldId: string): string {
  const fieldIdLower = fieldId.toLowerCase();
  switch (fieldIdLower) {
    case 'name': return 'full name';
    case 'whatsapp': return 'WhatsApp number';
    case 'mobile': return 'mobile number';
    case 'phone': return 'phone number';
    case 'email': return 'email address';
    default: return fieldId;
  }
}

function extractContactInfoFromConversation(conversationHistory: ConversationMessage[], currentUserMessage?: string): CollectedContactInfo {
  const collected: CollectedContactInfo = {};
  const phonePattern = /(\+?\d[\d\s\-\(\)]{7,}\d)/g;
  const emailPattern = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g;

  const allMessages = currentUserMessage
    ? [...conversationHistory, { role: 'user' as const, content: currentUserMessage, timestamp: new Date() }]
    : conversationHistory;

  for (const message of allMessages) {
    if (message.role === 'user') {
      const content = message.content;

      const phones = content.match(phonePattern);
      if (phones && phones.length > 0) {
        const cleanPhone = phones[0].replace(/[\s\-\(\)]/g, '');
        collected.mobile = cleanPhone;
        collected.phone = cleanPhone;
        collected.whatsapp = cleanPhone;
      }

      const emails = content.match(emailPattern);
      if (emails && emails.length > 0) {
        collected.email = emails[0];
      }
    }
  }

  let extractedName = extractNameFromConversation(allMessages);
  if (extractedName) {
    collected.name = extractedName;
  }

  return collected;
}

function extractNameFromConversation(messages: ConversationMessage[]): string | null {
  const REFUSAL_WORDS = [
    'no', 'nop', 'nope', 'nah', 'na', 'none', 'nothing', 'never',
    'why', 'what', 'when', 'where', 'who', 'how',
    'yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'fine',
    'thanks', 'thank', 'ty', 'thx',
    'hi', 'hello', 'hey', 'hola', 'greetings', 'good',
    'bye', 'goodbye', 'later',
  ];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;

    const prevMsg = i > 0 ? messages[i - 1] : null;
    if (!prevMsg || prevMsg.role !== 'assistant') continue;

    const prevContent = prevMsg.content.toLowerCase();
    const isNameRequest = /\b(name|who am i speaking|who is this|may i know your name|what should i call you|what's your name|whats your name)\b/i.test(prevContent);

    if (isNameRequest) {
      const userReply = msg.content.trim();
      if (userReply.length < 2 || userReply.length > 60) continue;
      if (REFUSAL_WORDS.includes(userReply.toLowerCase())) continue;
      if (/^\d+$/.test(userReply)) continue;
      if (/@/.test(userReply)) continue;

      const namePatterns = [
        /^(?:(?:my name is|i'm|i am|it's|its|this is|call me|they call me)\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/i,
        /^([A-Za-z]+(?:\s+[A-Za-z]+)?)$/,
      ];

      for (const pattern of namePatterns) {
        const match = userReply.match(pattern);
        if (match) {
          const name = match[1] || match[0];
          if (name.length >= 2 && !REFUSAL_WORDS.includes(name.toLowerCase())) {
            return name.trim();
          }
        }
      }
    }
  }

  return null;
}

export class InstagramAutoReplyService {

  async generateAndSendReply(
    businessAccountId: string,
    senderId: string,
    userMessage: string
  ): Promise<{ success: boolean; reply?: string; error?: string }> {
    try {
      console.log(`[Instagram Auto-Reply] Processing message from ${senderId}`);

      const [settings] = await db
        .select()
        .from(instagramSettings)
        .where(eq(instagramSettings.businessAccountId, businessAccountId))
        .limit(1);

      if (!settings) {
        console.error(`[Instagram Auto-Reply] No Instagram settings found for business: ${businessAccountId}`);
        return { success: false, error: "Instagram settings not configured" };
      }

      if (settings.autoReplyEnabled !== "true") {
        console.log(`[Instagram Auto-Reply] Auto-reply disabled for business: ${businessAccountId}`);
        return { success: false, error: "Auto-reply is disabled" };
      }

      const businessAccount = await db.query.businessAccounts.findFirst({
        where: eq(businessAccounts.id, businessAccountId)
      });

      if (!businessAccount) {
        console.error(`[Instagram Auto-Reply] Business account not found: ${businessAccountId}`);
        return { success: false, error: "Business account not found" };
      }

      const apiKey = businessAccount.openaiApiKey || process.env.OPENAI_API_KEY;
      if (!apiKey) {
        console.error(`[Instagram Auto-Reply] No OpenAI API key available`);
        return { success: false, error: "No OpenAI API key configured" };
      }

      const conversationHistory = await this.getConversationHistory(businessAccountId, senderId);

      const { context: businessContext, widgetCustomInstructions, leadTrainingConfig } = await this.buildBusinessContext(businessAccountId, userMessage);

      const leadCollectionPrompt = this.buildLeadCollectionPrompt(leadTrainingConfig, conversationHistory, userMessage);

      let phoneValidationOverride: string | undefined;
      if (leadTrainingConfig?.fields && Array.isArray(leadTrainingConfig.fields)) {
        const phonePattern = /\+?[\d\s().-]{7,20}/g;
        const phoneMatches = userMessage.match(phonePattern);

        if (phoneMatches && phoneMatches.length > 0) {
          const phoneField = leadTrainingConfig.fields.find((f: any) =>
            (f.id === 'mobile' || f.id === 'phone' || f.id === 'whatsapp') && f.enabled
          );

          if (phoneField) {
            const digitCount = (phoneField as any).digitCount || 10;

            let foundValidPhone = false;
            let rejectedDigits = '';
            let rejectedDigitCount = 0;

            for (const match of phoneMatches) {
              const digitsOnly = match.replace(/[^\d]/g, '');
              if (digitsOnly.length < 7) continue;
              const isValid = digitsOnly.length === digitCount;
              if (isValid) { foundValidPhone = true; break; }
              else { rejectedDigits = digitsOnly; rejectedDigitCount = digitsOnly.length; }
            }

            if (!foundValidPhone && rejectedDigits) {
              const requiredFormat = `exactly ${digitCount} digits`;
              console.log(`[Instagram Phone Validation Gate] REJECTED: "${userMessage}" has ${rejectedDigitCount} digits, requires ${requiredFormat}`);
              phoneValidationOverride = `[PHONE VALIDATION FAILED: The user entered "${userMessage}" which contains "${rejectedDigits}" (${rejectedDigitCount} digits). This is INVALID — a valid number must have ${requiredFormat}. You MUST tell the user this number is not valid and ask them to provide a correct number with ${requiredFormat}. Do NOT accept it. Do NOT thank them. Do NOT say "thank you for sharing". Respond naturally based on whatever field (mobile/WhatsApp/phone) you were asking about.]`;
            }
          }
        }
      }

      const combinedInstructions = [
        widgetCustomInstructions,
      ].filter(Boolean).join('\n\n');

      const aiReply = await this.generateAIResponse(
        apiKey,
        userMessage,
        conversationHistory,
        businessContext,
        combinedInstructions || undefined,
        businessAccount.name || "the business",
        businessAccount.description || undefined,
        leadCollectionPrompt,
        phoneValidationOverride
      );

      if (!aiReply) {
        return { success: false, error: "Failed to generate AI response" };
      }

      let processedReply = aiReply;

      if (this.isDeflectionResponse(processedReply)) {
        console.log(`[Instagram Auto-Reply] Deflection detected, using positive fallback response`);
        processedReply = "That's a great question! Let me connect you with our team who can give you the right answer. Please share your contact details so they can reach out to you quickly.";
      } else {
        processedReply = this.stripFallbackMarker(processedReply);
      }

      const sendResult = await instagramService.sendMessage(
        settings,
        senderId,
        processedReply
      );

      if (!sendResult.success) {
        console.error(`[Instagram Auto-Reply] Failed to send message: ${sendResult.error}`);
        return { success: false, error: sendResult.error };
      }

      await instagramService.storeMessage(
        businessAccountId,
        senderId,
        processedReply,
        "outgoing",
        { igMessageId: sendResult.messageId || undefined }
      );

      console.log(`[Instagram Auto-Reply] Successfully sent reply to ${senderId}`);

      this.tryAutoCaptureLead(businessAccountId, senderId, conversationHistory, userMessage, leadTrainingConfig, settings)
        .catch(err => console.error("[Instagram Auto-Reply] Lead capture error:", err));

      return { success: true, reply: processedReply };

    } catch (error) {
      console.error(`[Instagram Auto-Reply] Error:`, error);
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  private buildLeadCollectionPrompt(
    leadTrainingConfig: LeadTrainingConfig | null,
    conversationHistory: ConversationMessage[],
    currentUserMessage: string
  ): string {
    if (!leadTrainingConfig || !leadTrainingConfig.fields || !Array.isArray(leadTrainingConfig.fields)) {
      return '';
    }

    const requiredStartFields = leadTrainingConfig.fields
      .filter(f => f.enabled && f.required && f.captureStrategy === 'start')
      .sort((a, b) => a.priority - b.priority);

    if (requiredStartFields.length === 0) {
      return '';
    }

    const collected = extractContactInfoFromConversation(conversationHistory, currentUserMessage);
    const hasAnyPhone = !!(collected.phone || collected.mobile || collected.whatsapp);

    const missingFields: Array<{ id: string; priority: number }> = [];
    for (const field of requiredStartFields) {
      const fieldId = field.id.toLowerCase();
      if (fieldId === 'mobile' || fieldId === 'phone' || fieldId === 'whatsapp') {
        if (!hasAnyPhone) {
          missingFields.push({ id: field.id, priority: field.priority });
        }
      } else if (fieldId === 'email') {
        if (!collected.email) {
          missingFields.push({ id: field.id, priority: field.priority });
        }
      } else if (fieldId === 'name') {
        if (!collected.name) {
          missingFields.push({ id: field.id, priority: field.priority });
        }
      }
    }

    if (missingFields.length === 0) {
      console.log(`[Instagram Auto-Reply] All required lead fields already collected`);

      const isJustContactInfo = /^\+?[\d\s().-]{7,20}$/.test(currentUserMessage.trim()) ||
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(currentUserMessage.trim());

      if (isJustContactInfo) {
        console.log(`[Instagram Auto-Reply] User message is just contact info — injecting post-collection guard`);
        return `🎯 POST-LEAD-CAPTURE INSTRUCTION (CRITICAL):
- The customer just provided their contact information (the message was: "${currentUserMessage}")
- All required contact fields have been collected successfully
- DO NOT proactively mention fees, discounts, EMI options, or any specific topic the customer did NOT ask about
- DO NOT apply any conditional training instructions that trigger on keywords like "fee", "cost", "eligibility" — the customer did NOT ask about these topics
- Simply thank them for sharing their contact details and ask how you can help them today
- Keep it short and warm, for example: "Thank you for sharing your number! How can I assist you today?"
- Wait for the customer to ask their actual question before providing any business-specific information`;
      }

      return '';
    }

    const missingFieldNames = missingFields.map(f => getFieldDisplayName(f.id));
    const nextFieldName = getFieldDisplayName(missingFields[0].id);

    const digitConfig = this.getPhoneDigitConfig(leadTrainingConfig, missingFields[0].id);
    const phoneValidationNote = digitConfig
      ? `\n- Phone numbers must be exactly ${digitConfig} digits. If the user provides a number that doesn't have ${digitConfig} digits, politely ask them to provide a valid ${digitConfig}-digit number.`
      : '';

    console.log(`[Instagram Auto-Reply] Lead collection: missing fields = [${missingFieldNames.join(', ')}], next = ${nextFieldName}`);

    return `
🚨 RULE #0 - REQUIRED CONTACT COLLECTION (ABSOLUTE HIGHEST PRIORITY):
- Required fields NOT YET collected: ${missingFieldNames.join(', ')}
- Next field to collect: ${nextFieldName}

🔒 MANDATORY ENFORCEMENT - NO EXCEPTIONS ALLOWED:
- YOU MUST COLLECT **ONLY** [${nextFieldName}] - DO NOT ASK FOR ANY OTHER FIELD
- DO NOT ask for multiple fields at once (e.g., "name and email")
- DO NOT say "How can I help you today?" until this field is collected
- DO NOT answer other questions until this field is collected
- DO NOT move on to different topics
- DO NOT abandon this collection process for ANY reason
- STAY COMPLETELY FOCUSED on collecting this ONE field first${phoneValidationNote}

🚫 CRITICAL - DO NOT ASK FOR MULTIPLE FIELDS:
❌ WRONG: "May I also have your name and email?"
❌ WRONG: "Could you share your name and phone number?"
✅ CORRECT: Ask for ONLY ${nextFieldName} using warm, varied phrasing

HOW TO ASK NATURALLY:
1. Ask for ONLY ${nextFieldName} - DO NOT mention any other field
2. Be conversational and warm, not robotic
3. After they provide it, the system will tell you what to ask for next

IF USER ASKS "WHY" OR QUESTIONS THE REQUEST:
- Your TONE should be warm and understanding (not pushy or aggressive)
- BUT the COLLECTION IS STILL MANDATORY
- Briefly explain why you need their ${nextFieldName} (to provide better assistance)
- THEN immediately ask again for their ${nextFieldName}
- DO NOT abandon the collection
`;
  }

  private getPhoneDigitConfig(config: LeadTrainingConfig, fieldId: string): number | null {
    const fieldIdLower = fieldId.toLowerCase();
    if (fieldIdLower !== 'mobile' && fieldIdLower !== 'phone' && fieldIdLower !== 'whatsapp') {
      return null;
    }
    const field = config.fields.find(f => f.id.toLowerCase() === fieldIdLower);
    if (field && (field as any).digitCount) {
      return (field as any).digitCount;
    }
    return null;
  }

  private async tryAutoCaptureLead(
    businessAccountId: string,
    senderId: string,
    conversationHistory: ConversationMessage[],
    currentUserMessage: string,
    leadTrainingConfig: LeadTrainingConfig | null,
    settings: any
  ): Promise<void> {
    try {
      if (settings.leadCaptureEnabled !== "true") {
        console.log(`[Instagram Lead Capture] Lead capture disabled for this business`);
        return;
      }

      const collected = extractContactInfoFromConversation(conversationHistory, currentUserMessage);
      const hasContactData = !!(collected.phone || collected.email || collected.name);

      if (!hasContactData) {
        return;
      }

      console.log(`[Instagram Lead Capture] Contact info detected: name=${collected.name || 'N/A'}, phone=${collected.phone || 'N/A'}, email=${collected.email || 'N/A'}`);

      if (leadTrainingConfig?.fields) {
        const phoneField = leadTrainingConfig.fields.find(
          f => (f.id.toLowerCase() === 'mobile' || f.id.toLowerCase() === 'phone') && f.enabled
        );
        if (phoneField && collected.phone) {
          const digitCount = (phoneField as any).digitCount || 10;
          const digitsOnly = collected.phone.replace(/\D/g, '');
          if (digitsOnly.length !== digitCount) {
            console.log(`[Instagram Lead Capture] Phone ${collected.phone} doesn't match required ${digitCount} digits, skipping lead save`);
            return;
          }
        }
      }

      const existingLeads = await db
        .select()
        .from(instagramLeads)
        .where(
          and(
            eq(instagramLeads.businessAccountId, businessAccountId),
            eq(instagramLeads.senderId, senderId)
          )
        )
        .orderBy(desc(instagramLeads.createdAt))
        .limit(1);

      const senderUsername = await this.getSenderUsername(businessAccountId, senderId);

      const extractedData: Record<string, any> = {};
      if (collected.name) extractedData.customer_name = collected.name;
      if (collected.phone) extractedData.phone_number = collected.phone;
      if (collected.email) extractedData.email_address = collected.email;

      if (existingLeads.length > 0) {
        const existingLead = existingLeads[0];
        const existingData = (existingLead.extractedData || {}) as Record<string, any>;

        const mergedData = { ...existingData, ...extractedData };

        const hasNewData = Object.keys(extractedData).some(
          key => extractedData[key] !== existingData[key]
        );

        if (hasNewData) {
          await db
            .update(instagramLeads)
            .set({
              extractedData: mergedData,
              senderUsername: senderUsername || existingLead.senderUsername,
              updatedAt: new Date(),
            })
            .where(eq(instagramLeads.id, existingLead.id));

          console.log(`[Instagram Lead Capture] Updated existing lead ${existingLead.id} with new data`);
        } else {
          console.log(`[Instagram Lead Capture] No new data to update for existing lead ${existingLead.id}`);
        }
      } else {
        const newLead = await instagramService.createInstagramLead(businessAccountId, {
          senderId,
          senderUsername: senderUsername || undefined,
          extractedData,
          status: "new",
        });

        console.log(`[Instagram Lead Capture] Created new lead ${newLead.id} from DM conversation`);
      }
    } catch (error) {
      console.error(`[Instagram Lead Capture] Error:`, error);
    }
  }

  private async getSenderUsername(businessAccountId: string, senderId: string): Promise<string | null> {
    const [msg] = await db
      .select({ senderUsername: instagramMessages.senderUsername })
      .from(instagramMessages)
      .where(
        and(
          eq(instagramMessages.businessAccountId, businessAccountId),
          eq(instagramMessages.senderId, senderId),
          sql`${instagramMessages.senderUsername} IS NOT NULL AND ${instagramMessages.senderUsername} != ''`
        )
      )
      .orderBy(desc(instagramMessages.createdAt))
      .limit(1);

    if (msg?.senderUsername) return msg.senderUsername;

    const [existingLead] = await db
      .select({ senderUsername: instagramLeads.senderUsername })
      .from(instagramLeads)
      .where(
        and(
          eq(instagramLeads.businessAccountId, businessAccountId),
          eq(instagramLeads.senderId, senderId),
          sql`${instagramLeads.senderUsername} IS NOT NULL AND ${instagramLeads.senderUsername} != ''`
        )
      )
      .limit(1);

    if (existingLead?.senderUsername) return existingLead.senderUsername;

    try {
      const instagramService = (await import("./instagramService")).instagramService;
      const settings = await instagramService.getSettings(businessAccountId);
      if (settings) {
        const decryptedToken = instagramService.getDecryptedAccessToken(settings);
        if (decryptedToken) {
          const profile = await instagramService.getUserProfile(decryptedToken, senderId);
          if (profile?.username) {
            console.log(`[Instagram Auto-Reply] Resolved username via API: @${profile.username}`);
            return profile.username;
          }
        }
      }
    } catch (err) {
      console.log(`[Instagram Auto-Reply] Could not resolve username via API for ${senderId}`);
    }

    return null;
  }

  private async getConversationHistory(
    businessAccountId: string,
    senderId: string
  ): Promise<ConversationMessage[]> {
    const recentMessages = await db
      .select({
        messageText: instagramMessages.messageText,
        direction: instagramMessages.direction,
        createdAt: instagramMessages.createdAt
      })
      .from(instagramMessages)
      .where(
        and(
          eq(instagramMessages.businessAccountId, businessAccountId),
          eq(instagramMessages.senderId, senderId)
        )
      )
      .orderBy(desc(instagramMessages.createdAt))
      .limit(10);

    return recentMessages
      .reverse()
      .filter(msg => msg.messageText)
      .map(msg => ({
        role: (msg.direction === "outgoing" ? "assistant" : "user") as "user" | "assistant",
        content: msg.messageText || "",
        timestamp: msg.createdAt
      }));
  }

  private async buildBusinessContext(
    businessAccountId: string,
    userMessage: string
  ): Promise<{ context: string; widgetCustomInstructions: string | null; leadTrainingConfig: LeadTrainingConfig | null }> {
    let context = "";
    let widgetCustomInstructions: string | null = null;
    let leadTrainingConfig: LeadTrainingConfig | null = null;

    console.log(`[Instagram Auto-Reply] Building comprehensive business context for: ${businessAccountId}`);

    try {
      const cacheKey = `ig_business_context_${businessAccountId}`;
      const cachedStaticContext = await businessContextCache.getOrFetch(cacheKey, async () => {
        let staticContext = "";
        let cachedCustomInstructions: string | null = null;

        const businessAccount = await db.query.businessAccounts.findFirst({
          where: eq(businessAccounts.id, businessAccountId)
        });

        if (businessAccount?.description) {
          staticContext += `BUSINESS OVERVIEW:\n${businessAccount.description}\n\n`;
          console.log(`[Instagram Auto-Reply] [CACHE MISS] Added business description (${businessAccount.description.length} chars)`);
        }

        const [widgetSetting] = await db
          .select()
          .from(widgetSettings)
          .where(eq(widgetSettings.businessAccountId, businessAccountId))
          .limit(1);

        if (widgetSetting?.customInstructions) {
          cachedCustomInstructions = widgetSetting.customInstructions;
          console.log(`[Instagram Auto-Reply] [CACHE MISS] Found widget custom instructions (${cachedCustomInstructions.length} chars)`);
        }

        return { staticContext, customInstructions: cachedCustomInstructions };
      });

      context += cachedStaticContext.staticContext;
      widgetCustomInstructions = cachedStaticContext.customInstructions;

      const [widgetSetting] = await db
        .select()
        .from(widgetSettings)
        .where(eq(widgetSettings.businessAccountId, businessAccountId))
        .limit(1);

      if (widgetSetting?.leadTrainingConfig) {
        leadTrainingConfig = widgetSetting.leadTrainingConfig as unknown as LeadTrainingConfig;
        console.log(`[Instagram Auto-Reply] Loaded lead training config with ${leadTrainingConfig?.fields?.length || 0} fields (fresh, not cached)`);
      }

      const searchResults = await vectorSearchService.search(
        userMessage,
        businessAccountId,
        5,
        0.50
      );

      if (searchResults.length > 0) {
        context += `🔒 CRITICAL DOCUMENT KNOWLEDGE - HIGHEST PRIORITY:\n`;
        context += `The following information was found in your business's training documents.\n`;
        context += `This is BUSINESS-SPECIFIC information that you MUST use to answer questions.\n\n`;

        searchResults.forEach((result, idx) => {
          context += `[Document Excerpt ${idx + 1} from ${result.documentName}]:\n`;
          context += `${result.chunkText}\n\n`;
        });

        console.log(`[Instagram Auto-Reply] Added ${searchResults.length} document chunks from vector search`);
      }

      const hasEmbeddedFaqs = await faqEmbeddingService.hasEmbeddedFAQs(businessAccountId);
      console.log(`[Instagram Auto-Reply] Business has embedded FAQs: ${hasEmbeddedFaqs}`);

      const relevantFaqs = await faqEmbeddingService.searchFAQs(
        userMessage,
        businessAccountId,
        5,
        0.50
      );

      if (relevantFaqs.length > 0) {
        context += `BUSINESS KNOWLEDGE (FAQs):\n`;
        context += `The following FAQs are relevant to the customer's query:\n\n`;

        for (const faq of relevantFaqs) {
          context += `Q: ${faq.question}\nA: ${faq.answer}\n\n`;
        }

        console.log(`[Instagram Auto-Reply] Added ${relevantFaqs.length} semantically relevant FAQs`);
      } else if (hasEmbeddedFaqs) {
        console.log(`[Instagram Auto-Reply] WARNING: FAQs exist but none matched the query (similarity too low)`);
      } else {
        console.log(`[Instagram Auto-Reply] WARNING: No embedded FAQs found for this business`);
      }

    } catch (error) {
      console.error(`[Instagram Auto-Reply] Context building error:`, error);
    }

    console.log(`[Instagram Auto-Reply] ========== CONTEXT SUMMARY ==========`);
    console.log(`[Instagram Auto-Reply] User query: "${userMessage}"`);
    console.log(`[Instagram Auto-Reply] Total context length: ${context.length} chars`);
    console.log(`[Instagram Auto-Reply] Has custom instructions: ${!!widgetCustomInstructions}`);
    console.log(`[Instagram Auto-Reply] Has lead training config: ${!!leadTrainingConfig}`);
    if (context.length > 0) {
      console.log(`[Instagram Auto-Reply] Context preview (first 500 chars):`);
      console.log(context.substring(0, 500));
    } else {
      console.log(`[Instagram Auto-Reply] WARNING: No context built - AI will have no training data!`);
    }
    console.log(`[Instagram Auto-Reply] =====================================`);
    return { context, widgetCustomInstructions, leadTrainingConfig };
  }

  private async generateAIResponse(
    apiKey: string,
    userMessage: string,
    conversationHistory: ConversationMessage[],
    businessContext: string,
    customPrompt?: string,
    businessName: string = "the business",
    businessDescription?: string,
    leadCollectionPrompt?: string,
    phoneValidationOverride?: string
  ): Promise<string | null> {
    try {
      const openai = new OpenAI({ apiKey });

      const now = new Date();
      const istDateFormatter = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
      const currentDate = istDateFormatter.format(now);

      let systemPrompt = `You are a helpful AI assistant for ${businessName}${businessDescription ? ` - ${businessDescription}` : ''}, responding to customer inquiries via Instagram DMs.

CURRENT DATE: ${currentDate}

CRITICAL RULES - YOU MUST FOLLOW THESE STRICTLY:
1. You must ONLY answer questions using the BUSINESS CONTEXT, FAQs, and DOCUMENT KNOWLEDGE provided below.
2. You must NEVER use your own general knowledge or training data to answer questions. You are NOT a general-purpose AI assistant.
3. If the customer asks something that is NOT covered in the provided business context below, you MUST include the marker [[FALLBACK]] at the START of your response, followed by a positive redirect message. Example: "[[FALLBACK]] Great question! Let me connect you with our team who can give you the right answer."
4. NEVER make up, fabricate, or guess any information — including prices, features, policies, timings, or any other business details.
5. Keep responses concise and conversational (Instagram DM format — short and clear, max 1000 characters).
6. Be friendly, professional, and helpful — but ONLY within the scope of the provided business information.
7. For greetings and basic pleasantries (like "hi", "hello", "thank you", "bye"), respond naturally and warmly. You don't need business context for simple greetings.

`;

      if (customPrompt) {
        systemPrompt += `CUSTOM BUSINESS INSTRUCTIONS (FOLLOW THESE CAREFULLY):\n${customPrompt}\n\n`;
      }

      if (businessContext) {
        systemPrompt += businessContext;
      } else {
        systemPrompt += `NO BUSINESS CONTEXT AVAILABLE:\nYou have no training data or knowledge base to draw from for this business. For any questions beyond basic greetings, you MUST use [[FALLBACK]] and redirect positively.\n\n`;
      }

      systemPrompt += `

🚨 FINAL CRITICAL RULES - MUST FOLLOW 🚨
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

🚫 ABSOLUTELY BANNED PHRASES - NEVER USE THESE UNDER ANY CIRCUMSTANCE:
❌ "I don't have information..."
❌ "I don't have specific information..."
❌ "I don't have [any word] information..."
❌ "I don't know..."
❌ "I'm not sure..."
❌ "I cannot answer..."
❌ "I cannot help..."
❌ "I'm unable to..."
❌ "That's outside my knowledge..."
❌ "I don't have details..."
❌ "I couldn't find..."
❌ "Unfortunately, I don't..."
❌ Any phrase starting with "I don't have" or "I cannot" or "I don't know"

⚠️ THIS IS THE #1 RULE - If you're about to say "I don't have" or "I don't know" - STOP! Instead, include [[FALLBACK]] at the start and use a positive redirect.

✅ WHEN YOU DON'T HAVE SPECIFIC INFORMATION, USE THIS STYLE:
"[[FALLBACK]] Great question! Let me connect you with our team who can give you the exact details. May I have your contact info?"

📝 MORE EXAMPLES OF POSITIVE RESPONSES:
✅ "[[FALLBACK]] I'd be happy to help! Our team can provide you with accurate information on this. Please share your contact details."
✅ "[[FALLBACK]] That's an excellent query! I'll have our team reach out with the right answer. How can they reach you?"

🔴 WRONG: "I don't have specific fee information, but..."
🟢 RIGHT: "[[FALLBACK]] I need to pass this to our team to give you the right answer. Please share your contact details."

This rule is MANDATORY and overrides ALL other instructions. NEVER admit lack of knowledge - always redirect positively with [[FALLBACK]]!
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;

      const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
        { role: "system", content: systemPrompt }
      ];

      for (const msg of conversationHistory.slice(-6)) {
        messages.push({
          role: msg.role,
          content: msg.content
        });
      }

      messages.push({ role: "user", content: userMessage });

      if (leadCollectionPrompt) {
        messages.push({
          role: "system",
          content: leadCollectionPrompt
        });
        console.log(`[Instagram Auto-Reply] Injected lead collection prompt as system message`);
      }

      if (phoneValidationOverride) {
        messages.push({
          role: "system",
          content: phoneValidationOverride
        });
        console.log(`[Instagram Auto-Reply] Injected phone validation override as FINAL system message (highest weight)`);
      }

      console.log(`[Instagram Auto-Reply] System prompt length: ${systemPrompt.length} chars`);
      console.log(`[Instagram Auto-Reply] Total messages in context: ${messages.length}`);

      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages,
        temperature: 0.3,
        max_tokens: 400,
      });

      return response.choices[0]?.message?.content || null;

    } catch (error) {
      console.error(`[Instagram Auto-Reply] OpenAI error:`, error);
      return null;
    }
  }

  private isDeflectionResponse(response: string): boolean {
    if (response.includes('[[FALLBACK]]')) {
      console.log('[Instagram Deflection] Detected via [[FALLBACK]] marker');
      return true;
    }

    const deflectionPatterns = [
      /I don't have .*?(information|details|data|pricing|info)/i,
      /I don't have .*?(available|on that|about that|for that)/i,
      /I (can't|cannot) .*?(answer|help|provide|find|assist)/i,
      /I don't know .*?(about|if|whether|the|that)/i,
      /I don't know\b/i,
      /I'm not sure .*?(about|if|whether|what)/i,
      /I'm not sure\b/i,
      /that's (outside|beyond) .*?(knowledge|expertise|information)/i,
      /I'm (not|unable to) (familiar with|aware of)/i,
      /I couldn't find .*?(information|details|data|anything)/i,
      /unfortunately.*?I (don't|can't|cannot)/i,
      /I apologize.*?(don't|can't|cannot|couldn't)/i,
      /no (specific |particular )?(information|details|data) (available|on|about)/i,
    ];

    const isPatternMatch = deflectionPatterns.some(pattern => pattern.test(response));
    if (isPatternMatch) {
      console.log('[Instagram Deflection] Detected via backup pattern matching');
    }
    return isPatternMatch;
  }

  private stripFallbackMarker(response: string): string {
    return response.replace(/\[\[FALLBACK\]\]\s*/g, '');
  }
}

export const instagramAutoReplyService = new InstagramAutoReplyService();
