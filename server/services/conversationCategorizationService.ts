import OpenAI from "openai";
import { db } from "../db";
import { conversations, messages, widgetSettings, businessAccounts } from "@shared/schema";
import { eq, and, isNull, desc, sql } from "drizzle-orm";

interface CategorizationResult {
  category: string;
  subcategory: string;
  confidence: number;
}

async function getBusinessContext(businessAccountId: string): Promise<string> {
  try {
    const [business] = await db
      .select({
        name: businessAccounts.name,
        description: businessAccounts.description,
        website: businessAccounts.website,
      })
      .from(businessAccounts)
      .where(eq(businessAccounts.id, businessAccountId));

    const [widget] = await db
      .select({
        customInstructions: widgetSettings.customInstructions,
      })
      .from(widgetSettings)
      .where(eq(widgetSettings.businessAccountId, businessAccountId));

    const parts: string[] = [];
    if (business?.name) parts.push(`Business: ${business.name}`);
    if (business?.description) parts.push(`Description: ${business.description}`);
    if (business?.website) parts.push(`Website: ${business.website}`);
    if (widget?.customInstructions) parts.push(`Custom Instructions: ${widget.customInstructions}`);

    return parts.join("\n") || "No business context available";
  } catch {
    return "No business context available";
  }
}

export async function categorizeConversation(
  conversationId: string,
  businessAccountId: string,
  openaiApiKey?: string
): Promise<CategorizationResult | null> {
  try {
    const conversationMessages = await db
      .select({ role: messages.role, content: messages.content })
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(messages.createdAt);

    if (conversationMessages.length === 0) {
      return null;
    }

    const userMessages = conversationMessages
      .filter(m => m.role === "user")
      .map(m => m.content)
      .join("\n");

    if (!userMessages.trim()) {
      return { category: "General", subcategory: "Greeting", confidence: 100 };
    }

    const apiKey = openaiApiKey || process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
    if (!apiKey) {
      console.error("[Categorization] No OpenAI API key available");
      return null;
    }

    const businessContext = await getBusinessContext(businessAccountId);

    const openai = new OpenAI({ apiKey });

    const transcript = conversationMessages
      .slice(0, 20)
      .map(m => `${m.role}: ${(m.content || "").substring(0, 200)}`)
      .join("\n");

    const response = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `You categorize customer conversations for a business. Use the business context below to generate relevant categories and subcategories that fit this specific business — do NOT use generic or hardcoded categories.

Business Context:
${businessContext}

Rules:
1. "category" = broad topic (e.g. "Pricing", "Product Info", "Support", "Enrollment", "Complaints"). Use Title Case. Keep it short (1-3 words).
2. "subcategory" = specific subtopic within that category (e.g. "Payment Plans", "Return Policy", "Course Duration"). Use Title Case. Keep it short (1-4 words).
3. Categories and subcategories must be relevant to THIS business — infer from the business description, website, and instructions what topics make sense.
4. Use "Spam" category for irrelevant/bot messages, "General" for greetings or vague messages.
5. Be consistent: similar conversations should get the same category/subcategory names.
6. confidence = 0-100 how confident you are.

Respond with JSON only: {"category": "...", "subcategory": "...", "confidence": 0-100}`
        },
        {
          role: "user",
          content: `Categorize this conversation:\n\n${transcript}`
        }
      ],
      temperature: 0.2,
      max_tokens: 100,
      response_format: { type: "json_object" }
    });

    const result = JSON.parse(response.choices[0].message.content || "{}");

    return {
      category: (result.category || "General").substring(0, 50),
      subcategory: (result.subcategory || "Other").substring(0, 50),
      confidence: Math.min(100, Math.max(0, result.confidence || 80)),
    };
  } catch (error) {
    console.error("[Categorization] Error:", error);
    return null;
  }
}

export async function categorizeAndSaveConversation(
  conversationId: string,
  businessAccountId: string,
  openaiApiKey?: string
): Promise<boolean> {
  const result = await categorizeConversation(conversationId, businessAccountId, openaiApiKey);

  if (!result) return false;

  try {
    await db.update(conversations)
      .set({
        category: result.category,
        subcategory: result.subcategory,
        categoryConfidence: result.confidence.toString()
      })
      .where(eq(conversations.id, conversationId));

    console.log(`[Categorization] Saved: ${result.category} > ${result.subcategory} (${result.confidence}%)`);
    return true;
  } catch (error) {
    console.error("[Categorization] Failed to save category:", error);
    return false;
  }
}

export async function batchCategorizeUncategorized(
  businessAccountId: string,
  limit: number = 50,
  openaiApiKey?: string
): Promise<{ processed: number; failed: number }> {
  const uncategorized = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.businessAccountId, businessAccountId),
        isNull(conversations.category)
      )
    )
    .orderBy(desc(conversations.createdAt))
    .limit(limit);

  let processed = 0;
  let failed = 0;

  for (const conv of uncategorized) {
    const success = await categorizeAndSaveConversation(conv.id, businessAccountId, openaiApiKey);
    if (success) {
      processed++;
    } else {
      failed++;
    }
  }

  return { processed, failed };
}

export async function getCategoryBreakdown(
  businessAccountId: string,
  fromDate?: Date,
  toDate?: Date
): Promise<{ category: string; count: number; label: string; subcategories: { subcategory: string; count: number }[] }[]> {
  const conditions = [
    eq(conversations.businessAccountId, businessAccountId),
    sql`${conversations.category} IS NOT NULL`
  ];

  if (fromDate) {
    conditions.push(sql`${conversations.createdAt} >= ${fromDate}`);
  }

  if (toDate) {
    conditions.push(sql`${conversations.createdAt} <= ${toDate}`);
  }

  const categoryResults = await db
    .select({
      category: conversations.category,
      count: sql<number>`count(*)::int`
    })
    .from(conversations)
    .where(and(...conditions))
    .groupBy(conversations.category);

  const subcategoryResults = await db
    .select({
      category: conversations.category,
      subcategory: conversations.subcategory,
      count: sql<number>`count(*)::int`
    })
    .from(conversations)
    .where(and(...conditions, sql`${conversations.subcategory} IS NOT NULL`))
    .groupBy(conversations.category, conversations.subcategory);

  const subcategoryMap = new Map<string, { subcategory: string; count: number }[]>();
  for (const row of subcategoryResults) {
    const cat = row.category || "Unknown";
    if (!subcategoryMap.has(cat)) subcategoryMap.set(cat, []);
    subcategoryMap.get(cat)!.push({
      subcategory: row.subcategory || "Other",
      count: row.count
    });
  }

  subcategoryMap.forEach((subs) => {
    subs.sort((a: { count: number }, b: { count: number }) => b.count - a.count);
  });

  return categoryResults.map(r => ({
    category: r.category || "Unknown",
    count: r.count,
    label: r.category || "Unknown",
    subcategories: subcategoryMap.get(r.category || "Unknown") || []
  }));
}
