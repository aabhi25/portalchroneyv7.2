import { storage } from '../storage';
import { ilike, or } from 'drizzle-orm';
import { addDays, startOfDay, endOfDay, format, parseISO, isAfter, isBefore } from 'date-fns';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';
import { updateLeadWithTopics } from './topicExtractionService';
import { extractUtmCampaign } from './leadsquaredService';
import { productTextEmbeddingService } from './productTextEmbeddingService';
import { productQueryParserService } from './productQueryParserService';

const IST_TIMEZONE = 'Asia/Kolkata';

// Auto-sync lead to LeadSquared CRM (async, non-blocking)
// changedFields: optional array of database field names that changed (for updates)
async function syncLeadToLeadSquared(
  lead: { id: string; name?: string | null; email?: string | null; phone?: string | null; leadsquaredLeadId?: string | null; sourceUrl?: string | null },
  businessAccountId: string,
  isUpdate: boolean = false,
  changedFields?: string[]
): Promise<void> {
  try {
    const settings = await storage.getWidgetSettings(businessAccountId);
    if (!settings?.leadsquaredEnabled || settings.leadsquaredEnabled !== 'true') {
      return;
    }
    
    if (!settings.leadsquaredAccessKey || !settings.leadsquaredSecretKey || !settings.leadsquaredRegion) {
      console.log('[LeadSquared-Tool] Auto-sync enabled but credentials not configured');
      return;
    }
    
    // Decrypt the stored secret key (it's encrypted in the database)
    const { decrypt } = await import('./encryptionService');
    let decryptedSecretKey: string;
    try {
      decryptedSecretKey = decrypt(settings.leadsquaredSecretKey);
    } catch (decryptError) {
      console.error('[LeadSquared-Tool] Failed to decrypt secret key:', decryptError);
      return;
    }
    
    const { createLeadSquaredService } = await import('./leadsquaredService');
    const leadsquaredService = await createLeadSquaredService({
      accessKey: settings.leadsquaredAccessKey,
      secretKey: decryptedSecretKey,
      region: settings.leadsquaredRegion as 'india' | 'us' | 'other',
      customHost: settings.leadsquaredCustomHost || undefined
    });
    
    // Get business account info for additional fields
    const businessAccount = await storage.getBusinessAccount(businessAccountId);
    
    // Get full lead record to access all fields (city, createdAt, whatsapp, etc.)
    const fullLead = await storage.getLead(lead.id, businessAccountId);
    
    // Get field mappings from database (dynamic, configurable)
    const fieldMappings = await storage.getLeadsquaredFieldMappings(businessAccountId);
    
    // Build context for dynamic field mapping (with full lead data for consistency)
    const sourceUrl = fullLead?.sourceUrl || lead.sourceUrl || null;
    const leadContext = {
      lead: {
        name: fullLead?.name || lead.name || null,
        email: fullLead?.email || lead.email || null,
        phone: fullLead?.phone || lead.phone || null,
        whatsapp: fullLead?.whatsapp || null,
        createdAt: fullLead?.createdAt || null,
        sourceUrl: sourceUrl,
      },
      session: {
        city: fullLead?.city || null,
        utmCampaign: extractUtmCampaign(sourceUrl),
        utmSource: null,
        utmMedium: null,
        pageUrl: sourceUrl,
      },
      business: {
        name: businessAccount?.name || null,
        website: businessAccount?.website || null,
      }
    };
    
    console.log('[LeadSquared-Tool] Auto-sync using dynamic field mappings, count:', fieldMappings.length);
    
    if (isUpdate && lead.leadsquaredLeadId) {
      console.log('[LeadSquared-Tool] Auto-syncing lead update:', lead.id, '→', lead.leadsquaredLeadId);
      const result = await leadsquaredService.updateLeadWithMappings(lead.leadsquaredLeadId, fieldMappings, leadContext, changedFields);
      
      if (result.success) {
        await storage.updateLead(lead.id, businessAccountId, {
          leadsquaredSyncStatus: 'synced',
          leadsquaredSyncedAt: new Date(),
          leadsquaredSyncPayload: result.syncPayload || null
        });
        console.log('[LeadSquared-Tool] Lead update synced successfully:', lead.id);
      } else {
        console.error('[LeadSquared-Tool] Lead update sync failed:', lead.id, result.message);
        await storage.updateLead(lead.id, businessAccountId, {
          leadsquaredSyncStatus: 'failed',
          leadsquaredSyncError: result.message
        });
      }
    } else {
      const action = isUpdate ? 'syncing existing unsynced lead' : 'syncing new lead';
      console.log(`[LeadSquared-Tool] Auto-${action}:`, lead.id);
      const result = await leadsquaredService.createLeadWithMappings(fieldMappings, leadContext);
      
      if (result.success && result.leadId) {
        await storage.updateLead(lead.id, businessAccountId, {
          leadsquaredLeadId: result.leadId,
          leadsquaredSyncStatus: 'synced',
          leadsquaredSyncedAt: new Date(),
          leadsquaredSyncPayload: result.syncPayload || null
        });
        console.log('[LeadSquared-Tool] Lead synced successfully:', lead.id, '→', result.leadId);
      } else {
        console.error('[LeadSquared-Tool] Lead sync failed:', lead.id, result.message);
        await storage.updateLead(lead.id, businessAccountId, {
          leadsquaredSyncStatus: 'failed',
          leadsquaredSyncError: result.message
        });
      }
    }
  } catch (error: any) {
    console.error('[LeadSquared-Tool] Auto-sync error:', error);
  }
}

interface ToolExecutionContext {
  businessAccountId: string;
  userId: string;
  conversationId?: string;
  visitorCity?: string;
  userMessage?: string; // For detecting language and translating product fields
}

interface ToolResponse {
  success: boolean;
  data?: any;
  message?: string;
  error?: string;
  [key: string]: any; // Allow additional properties like pagination
}

export class ToolExecutionService {
  static async executeTool(
    toolName: string,
    parameters: any,
    context: ToolExecutionContext,
    userMessage?: string,
    appointmentsEnabled: boolean = true
  ): Promise<ToolResponse> {
    try {
      switch (toolName) {
        case 'get_products':
          return await this.handleGetProducts(parameters, context);
        
        case 'get_faqs':
          return await this.handleGetFaqs(parameters, context);
        
        case 'capture_lead':
          return await this.handleCaptureLead(parameters, context, userMessage, appointmentsEnabled);
        
        case 'list_available_slots':
          return await this.handleListAvailableSlots(parameters, context);
        
        case 'book_appointment':
          return await this.handleBookAppointment(parameters, context);
        
        case 'get_journey_progress':
          return await this.handleGetJourneyProgress(context);
        
        case 'record_current_journey_answer':
          return await this.handleRecordCurrentJourneyAnswer(parameters, context);
        
        case 'skip_current_journey_step':
          return await this.handleSkipCurrentJourneyStep(parameters, context);
        
        case 'complete_journey':
          return await this.handleCompleteJourney(parameters, context);
        
        default:
          return {
            success: false,
            error: `Unknown tool: ${toolName}`
          };
      }
    } catch (error: any) {
      return this.createErrorResponse(error.message || 'Tool execution failed');
    }
  }

  private static createErrorResponse(error: string): ToolResponse {
    return {
      success: false,
      error
    };
  }

  private static createSuccessResponse(message?: string, data?: any): ToolResponse {
    return {
      success: true,
      ...(message && { message }),
      ...(data && { data })
    };
  }

  private static async runVectorSearch(
    query: string, 
    businessAccountId: string, 
    startTime: number
  ): Promise<{ products: any[], threshold: number }> {
    const thresholds = [0.6, 0.5, 0.4];
    
    for (const threshold of thresholds) {
      try {
        const vectorResults = await productTextEmbeddingService.searchProducts(
          query,
          businessAccountId,
          20,
          threshold
        );
        
        if (vectorResults.length > 0) {
          console.log(`[Product Search] Vector: "${query}" → ${vectorResults.length} matches (threshold: ${threshold}, ${Date.now() - startTime}ms)`);
          
          const products = await Promise.all(
            vectorResults.map(async (vr) => {
              const [categories, tags] = await Promise.all([
                storage.getProductCategories(vr.id),
                storage.getProductTags(vr.id)
              ]);
              
              return {
                id: vr.id,
                name: vr.name,
                description: vr.description,
                price: vr.price,
                imageUrl: vr.imageUrl,
                categories: categories.map(c => ({ id: c.id, name: c.name })),
                tags: tags.map(t => ({ id: t.id, name: t.name, color: t.color }))
              };
            })
          );
          
          return { products, threshold };
        }
      } catch (error: any) {
        console.log(`[Product Search] Vector search failed at threshold ${threshold}: ${error.message}`);
      }
    }
    
    return { products: [], threshold: 0 };
  }

  private static async findProductsByCategoryTag(
    productType: string, 
    businessAccountId: string
  ): Promise<any[]> {
    try {
      const typeLower = productType.toLowerCase();
      const allProducts = await storage.getAllProducts(businessAccountId);
      
      // Fetch categories/tags for ALL products in PARALLEL
      const productsWithMeta = await Promise.all(
        allProducts.map(async (p) => {
          const [categories, tags] = await Promise.all([
            storage.getProductCategories(p.id),
            storage.getProductTags(p.id)
          ]);
          return { product: p, categories, tags };
        })
      );
      
      // Helper function to check if search term matches target using word boundaries
      // Uses regex \b to prevent "ring" matching inside "earring"
      // Supports singular/plural matching (ring/rings)
      const wordsMatch = (searchTerm: string, targetName: string): boolean => {
        const searchLower = searchTerm.toLowerCase().trim();
        const targetLower = targetName.toLowerCase().trim();
        
        // Escape regex special characters in search term
        const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        
        // Build pattern that matches the search term as a whole word (with optional trailing 's')
        // \b = word boundary - prevents "ring" matching inside "earring"
        const searchBase = searchLower.endsWith('s') ? searchLower.slice(0, -1) : searchLower;
        const pattern = new RegExp(`\\b${escapeRegex(searchBase)}s?\\b`, 'i');
        
        return pattern.test(targetLower);
      };
      
      // Filter in memory for category/tag matches using word boundary matching
      const matchingProducts = productsWithMeta
        .filter(({ categories, tags }) => {
          const categoryMatch = categories.some(c => wordsMatch(typeLower, c.name));
          const tagMatch = tags.some(t => wordsMatch(typeLower, t.name));
          return categoryMatch || tagMatch;
        })
        .map(({ product: p, categories, tags }) => ({
          id: p.id,
          name: p.name,
          description: p.description,
          price: p.price,
          imageUrl: p.imageUrl,
          categories: categories.map(c => ({ id: c.id, name: c.name })),
          tags: tags.map(t => ({ id: t.id, name: t.name, color: t.color }))
        }));
      
      console.log(`[Product Search] Category/Tag match for "${productType}" → ${matchingProducts.length} products`);
      return matchingProducts;
    } catch (error: any) {
      console.log(`[Product Search] Category/tag search failed: ${error.message}`);
      return [];
    }
  }

  private static async handleGetProducts(params: any, context: ToolExecutionContext): Promise<ToolResponse> {
    const startTime = Date.now();
    
    // BROWSE INTENT DETECTION: Check if query is generic browsing request
    const browseIntentPatterns = [
      /^products?$/i,
      /^items?$/i,
      /^catalog(ue)?$/i,
      /^show\s*(me\s*)?(your\s*)?(all\s*)?(the\s*)?products?$/i,
      /^show\s*(me\s*)?(your\s*)?(all\s*)?(the\s*)?items?$/i,
      /^what\s*(do\s*)?you\s*have$/i,
      /^what('s|s)?\s*(in\s*)?(your\s*)?stock$/i,
      /^browse$/i,
      /^see\s*(all\s*)?products?$/i,
      /^view\s*(all\s*)?products?$/i,
      /^list\s*(all\s*)?products?$/i,
      /^all\s*products?$/i,
    ];
    
    const isBrowseIntent = params.search && browseIntentPatterns.some(pattern => pattern.test(params.search.trim()));
    
    if (isBrowseIntent) {
      console.log(`[Product Search] Browse intent detected for: "${params.search}" - returning random products`);
      
      // Get all products and return random selection
      const allProducts = await storage.getAllProducts(context.businessAccountId);
      
      if (allProducts.length > 0) {
        // Shuffle products for random selection
        const shuffled = [...allProducts].sort(() => Math.random() - 0.5);
        
        // Apply pagination - max 5 products per request
        const limit = 5;
        const offset = params.offset || 0;
        const totalCount = shuffled.length;
        const paginatedProducts = shuffled.slice(offset, offset + limit);
        const hasMore = (offset + limit) < totalCount;
        const nextOffset = hasMore ? offset + limit : null;
        
        // Fetch categories and tags for the paginated products
        let productsWithMeta = await Promise.all(
          paginatedProducts.map(async (p) => {
            const [categories, tags] = await Promise.all([
              storage.getProductCategories(p.id),
              storage.getProductTags(p.id)
            ]);
            return {
              id: p.id,
              name: p.name,
              description: p.description,
              price: p.price,
              imageUrl: p.imageUrl,
              categories: categories.map(c => ({ id: c.id, name: c.name })),
              tags: tags.map(t => ({ id: t.id, name: t.name, color: t.color }))
            };
          })
        );
        
        // Translate product fields if user message is in non-English language
        if (context.userMessage && productsWithMeta.length > 0) {
          productsWithMeta = await this.translateProductFieldsIfNeeded(productsWithMeta, context.userMessage, context.businessAccountId);
        }
        
        console.log(`[Product Search] Browse intent: returned ${productsWithMeta.length} of ${totalCount} random products (${Date.now() - startTime}ms)`);
        
        return {
          success: true,
          data: productsWithMeta,
          pagination: {
            total: totalCount,
            offset: offset,
            limit: limit,
            hasMore: hasMore,
            nextOffset: nextOffset,
            showing: productsWithMeta.length,
            filters: {
              search: params.search || null,
              minPrice: params.min_price !== undefined ? params.min_price : null,
              maxPrice: params.max_price !== undefined ? params.max_price : null,
            }
          },
          message: `Showing ${productsWithMeta.length} of ${totalCount} product(s)`
        };
      }
    }
    
    // ENTERPRISE: Parse query to extract structured attributes (color, type, price, etc.)
    let parsedQuery = null;
    if (params.search) {
      parsedQuery = await productQueryParserService.parseQuery(params.search, context.businessAccountId);
    }
    
    // Try vector search first if search query provided
    let filteredProducts: any[] = [];
    let usedVectorSearch = false;
    
    if (params.search) {
      // Run vector search AND category/tag match in PARALLEL
      const vectorSearchPromise = this.runVectorSearch(params.search, context.businessAccountId, startTime);
      const categoryTagPromise = parsedQuery?.productType 
        ? this.findProductsByCategoryTag(parsedQuery.productType, context.businessAccountId)
        : Promise.resolve([]);
      
      const [vectorResults, categoryTagResults] = await Promise.all([vectorSearchPromise, categoryTagPromise]);
      
      if (vectorResults.products.length > 0 || categoryTagResults.length > 0) {
        usedVectorSearch = true;
        
        // Merge and deduplicate results (vector results first, then category/tag matches)
        const seenIds = new Set<string>();
        const mergedProducts: any[] = [];
        
        // Add vector results first (higher priority)
        for (const p of vectorResults.products) {
          if (!seenIds.has(p.id)) {
            seenIds.add(p.id);
            mergedProducts.push(p);
          }
        }
        
        // Add category/tag matches (if not already included)
        for (const p of categoryTagResults) {
          if (!seenIds.has(p.id)) {
            seenIds.add(p.id);
            mergedProducts.push(p);
          }
        }
        
        console.log(`[Product Search] Query: "${params.search}" → vector: ${vectorResults.products.length}, category/tag: ${categoryTagResults.length}, merged: ${mergedProducts.length} (${Date.now() - startTime}ms)`);
        
        filteredProducts = mergedProducts;
        
        // ENTERPRISE: Apply structured filters based on parsed query
        if (parsedQuery) {
          const beforeFilter = filteredProducts.length;
          filteredProducts = productQueryParserService.filterProductsByParsedQuery(filteredProducts, parsedQuery);
          console.log(`[Product Search] Structured filter: ${beforeFilter} → ${filteredProducts.length} products`);
        }
      }
    }
    
    // Fall back to AI-based semantic search if vector search didn't work or no search query
    if (!usedVectorSearch) {
      // Get products filtered by business account at database level
      const businessProducts = await storage.getAllProducts(context.businessAccountId);

      // Fetch categories and tags for ALL products first (needed for search)
      const productsWithMeta = await Promise.all(
        businessProducts.map(async (p) => {
          const [categories, tags] = await Promise.all([
            storage.getProductCategories(p.id),
            storage.getProductTags(p.id)
          ]);

          return {
            id: p.id,
            name: p.name,
            description: p.description,
            price: p.price,
            imageUrl: p.imageUrl,
            categories: categories.map(c => ({ id: c.id, name: c.name })),
            tags: tags.map(t => ({ id: t.id, name: t.name, color: t.color }))
          };
        })
      );

      // Apply search if provided - use AI-based semantic matching
      filteredProducts = productsWithMeta;
      if (params.search) {
        try {
          // Use AI to find semantically matching products
          const productList = productsWithMeta.map((p, index) => 
            `${index + 1}. "${p.name}" - ${p.categories.map(c => c.name).join(', ') || 'No category'}`
          ).join('\n');
          
          // Get OpenAI API key for this business
          let apiKey = await storage.getBusinessAccountOpenAIKey(context.businessAccountId);
          
          // Decrypt API key if encrypted
          if (apiKey && apiKey.startsWith('enc:')) {
            try {
              const { decrypt } = await import('./encryptionService');
              apiKey = decrypt(apiKey);
            } catch (e) {
              console.log('[Product Search] Failed to decrypt API key, using global');
              apiKey = process.env.OPENAI_API_KEY || null;
            }
          }
          
          if (!apiKey) {
            apiKey = process.env.OPENAI_API_KEY || null;
          }
          
          if (apiKey && productsWithMeta.length > 0) {
            const OpenAI = (await import('openai')).default;
            const openai = new OpenAI({ apiKey });
            
            const response = await openai.chat.completions.create({
              model: 'gpt-4o-mini',
              messages: [
                {
                  role: 'system',
                  content: `You are a product search assistant. Given a search query and a list of products, return ONLY the numbers of products that match the search query semantically.

Consider:
- Synonyms (tshirt = t-shirt = tee = t shirt)
- Common variations (polo shirt includes polo t-shirt)
- Category matches (asking for "shirts" should include all shirt types)
- Partial matches are OK if semantically related

Return ONLY a JSON array of matching product numbers, like: [1, 3, 5]
If no products match, return: []`
                },
                {
                  role: 'user',
                  content: `Search query: "${params.search}"

Products:
${productList}`
                }
              ],
              temperature: 0,
              max_tokens: 200,
            });
            
            const content = response.choices[0]?.message?.content || '[]';
            // Extract JSON array from response
            const match = content.match(/\[[\d,\s]*\]/);
            if (match) {
              const matchingIndices: number[] = JSON.parse(match[0]);
              filteredProducts = matchingIndices
                .filter(i => i >= 1 && i <= productsWithMeta.length)
                .map(i => productsWithMeta[i - 1]);
              
              console.log(`[Product Search] Query: "${params.search}" → ${filteredProducts.length} matches (AI semantic matching, ${Date.now() - startTime}ms)`);
            } else {
              filteredProducts = [];
              console.log(`[Product Search] Query: "${params.search}" → 0 matches (AI returned no valid indices, ${Date.now() - startTime}ms)`);
            }
          } else {
            // No API key available, fall back to simple text matching
            const searchLower = params.search.toLowerCase().replace(/[-\s]/g, '');
            filteredProducts = productsWithMeta.filter(p => {
              const nameLower = (p.name || '').toLowerCase().replace(/[-\s]/g, '');
              const descLower = (p.description || '').toLowerCase().replace(/[-\s]/g, '');
              const categoryText = p.categories.map(c => c.name).join(' ').toLowerCase().replace(/[-\s]/g, '');
              return nameLower.includes(searchLower) || descLower.includes(searchLower) || categoryText.includes(searchLower);
            });
            console.log(`[Product Search] Query: "${params.search}" → ${filteredProducts.length} matches (simple text match - no API key, ${Date.now() - startTime}ms)`);
          }
        } catch (aiError: any) {
          console.log(`[Product Search] AI matching failed: ${aiError.message}, falling back to simple text match`);
          // Fall back to simple text matching that handles hyphen variations
          const searchLower = params.search.toLowerCase().replace(/[-\s]/g, '');
          filteredProducts = productsWithMeta.filter(p => {
            const nameLower = (p.name || '').toLowerCase().replace(/[-\s]/g, '');
            const descLower = (p.description || '').toLowerCase().replace(/[-\s]/g, '');
            const categoryText = p.categories.map(c => c.name).join(' ').toLowerCase().replace(/[-\s]/g, '');
            return nameLower.includes(searchLower) || descLower.includes(searchLower) || categoryText.includes(searchLower);
          });
          console.log(`[Product Search] Query: "${params.search}" → ${filteredProducts.length} matches (simple text fallback, ${Date.now() - startTime}ms)`);
        }
        
        // ENTERPRISE: Apply structured filters to AI fallback results
        if (parsedQuery && filteredProducts.length > 0) {
          const beforeFilter = filteredProducts.length;
          filteredProducts = productQueryParserService.filterProductsByParsedQuery(filteredProducts, parsedQuery);
          console.log(`[Product Search] Structured filter on fallback: ${beforeFilter} → ${filteredProducts.length} products`);
        }
      }
      
      // Trigger background embedding generation if products are missing embeddings
      if (businessProducts.length > 0) {
        const hasEmbeddings = businessProducts.some((p: any) => p.textEmbedding);
        if (!hasEmbeddings) {
          console.log(`[Product Search] No embeddings found - triggering background generation for ${context.businessAccountId}`);
          // Fire and forget - don't block the response
          import('./productTextEmbeddingService').then(({ productTextEmbeddingService }) => {
            productTextEmbeddingService.backfillEmbeddingsForBusiness(context.businessAccountId).catch(e => 
              console.log(`[Product Search] Background embedding generation failed: ${e.message}`)
            );
          });
        }
      }
    }

    // Apply price filters if provided
    if (params.min_price !== undefined || params.max_price !== undefined) {
      filteredProducts = filteredProducts.filter(p => {
        // Skip products without prices when filtering by price
        if (p.price === null || p.price === undefined) {
          return false;
        }
        
        const price = parseFloat(p.price.toString());
        
        // Check minimum price
        if (params.min_price !== undefined && price < params.min_price) {
          return false;
        }
        
        // Check maximum price
        if (params.max_price !== undefined && price > params.max_price) {
          return false;
        }
        
        return true;
      });
    }

    // Apply pagination - max 5 products per request
    const limit = 5;
    const offset = params.offset || 0;
    const totalCount = filteredProducts.length;
    let paginatedProducts = filteredProducts.slice(offset, offset + limit);
    const hasMore = (offset + limit) < totalCount;
    const nextOffset = hasMore ? offset + limit : null;

    // Translate product fields if user message is in non-English language
    if (context.userMessage && paginatedProducts.length > 0) {
      paginatedProducts = await this.translateProductFieldsIfNeeded(paginatedProducts, context.userMessage, context.businessAccountId);
    }

    return {
      success: true,
      data: paginatedProducts,
      pagination: {
        total: totalCount,
        offset: offset,
        limit: limit,
        hasMore: hasMore,
        nextOffset: nextOffset,
        showing: paginatedProducts.length,
        // Include original filters so "Show More" can maintain them
        filters: {
          search: params.search || null,
          minPrice: params.min_price !== undefined ? params.min_price : null,
          maxPrice: params.max_price !== undefined ? params.max_price : null,
        }
      },
      message: paginatedProducts.length > 0 
        ? `Showing ${paginatedProducts.length} of ${totalCount} product(s)` 
        : 'No products found'
    };
  }

  // Translate product names and descriptions to match user's language (if non-English)
  private static async translateProductFieldsIfNeeded(
    products: any[],
    userMessage: string,
    businessAccountId: string
  ): Promise<any[]> {
    try {
      // Get OpenAI API key for this business
      let apiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      
      if (apiKey && apiKey.startsWith('enc:')) {
        try {
          const { decrypt } = await import('./encryptionService');
          apiKey = decrypt(apiKey);
        } catch (e) {
          apiKey = process.env.OPENAI_API_KEY || null;
        }
      }
      
      if (!apiKey) {
        apiKey = process.env.OPENAI_API_KEY || null;
      }
      
      if (!apiKey) {
        console.log('[Product Translation] No API key available, skipping translation');
        return products;
      }

      const OpenAI = (await import('openai')).default;
      const openai = new OpenAI({ apiKey });

      // Build product list for translation
      const productsToTranslate = products.map((p, i) => ({
        index: i,
        name: p.name || '',
        description: p.description || ''
      }));

      // Let GPT detect language and translate in one call
      const response = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: `You analyze the user's message language and translate product info to match.

RULES:
1. If user message is in English → return {"skip": true}
2. If user message is in Hindi/Hinglish (romanized Hindi in Latin script) → translate to Hinglish (Latin script, NOT Devanagari)
3. If user message is in Hindi (Devanagari script) → translate to Hindi (Devanagari)
4. For any other language → translate to that language

Return JSON:
- If English: {"skip": true}
- If translation needed: {"translations": [{"index": 0, "name": "translated", "description": "translated"}, ...]}`
          },
          {
            role: 'user',
            content: `User message: "${userMessage}"

Products to translate:
${JSON.stringify(productsToTranslate)}`
          }
        ],
        temperature: 0.3,
        max_tokens: 1500,
        response_format: { type: 'json_object' }
      });

      const content = response.choices[0]?.message?.content || '{}';
      const parsed = JSON.parse(content);

      // If GPT says skip (English), return original products
      if (parsed.skip === true) {
        console.log('[Product Translation] User message is English, skipping translation');
        return products;
      }

      const translations = parsed.translations;

      if (Array.isArray(translations)) {
        console.log(`[Product Translation] Translated ${translations.length} products to match user language`);
        // Apply translations to products
        return products.map((product, i) => {
          const translation = translations.find((t: any) => t.index === i);
          if (translation) {
            return {
              ...product,
              name: translation.name || product.name,
              description: translation.description || product.description
            };
          }
          return product;
        });
      }

      console.log('[Product Translation] Unexpected response format, returning original products');
      return products;
    } catch (error: any) {
      console.log(`[Product Translation] Failed: ${error.message}, returning original products`);
      return products;
    }
  }

  private static async handleGetFaqs(params: any, context: ToolExecutionContext) {
    // Get FAQs filtered by business account at database level
    const businessFaqs = await storage.getAllFaqs(context.businessAccountId);

    // Apply search if provided - use keyword-based matching with relevance scoring
    let filteredFaqs = businessFaqs;
    if (params.search) {
      const searchLower = params.search.toLowerCase();
      
      // Extract keywords from search (remove common words and punctuation)
      const stopWords = ['is', 'are', 'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'from', 'about', 'tell', 'me'];
      const searchKeywords = searchLower
        .split(/\s+/)
        .map((word: string) => word.replace(/[^\w]/g, '')) // Strip punctuation: "fees?" → "fees"
        .filter((word: string) => word.length > 2 && !stopWords.includes(word));
      
      // Define high-priority keywords that indicate specific intent
      const highPriorityKeywords = {
        price: ['fees', 'fee', 'cost', 'costs', 'price', 'pricing', 'much', 'pay', 'payment', 'expensive'],
        duration: ['duration', 'long', 'time', 'years', 'months', 'period'],
        eligibility: ['eligible', 'eligibility', 'qualify', 'requirements', 'criteria'],
        emi: ['emi', 'emis', 'installment', 'installments', 'finance', 'financing']
      };
      
      // Calculate relevance score for each FAQ
      const faqsWithScores = businessFaqs.map(f => {
        const questionLower = f.question.toLowerCase();
        const answerLower = f.answer.toLowerCase();
        let score = 0;
        
        // HIGHEST PRIORITY: Exact phrase match in question (score: 100)
        if (questionLower.includes(searchLower)) {
          score += 100;
        }
        
        // HIGH PRIORITY: High-priority keyword matches in question (score: 10 per match)
        for (const [category, keywords] of Object.entries(highPriorityKeywords)) {
          const searchHasCategory = searchKeywords.some((sk: string) => keywords.includes(sk));
          const questionHasCategory = keywords.some((hpk: string) => questionLower.includes(hpk));
          
          if (searchHasCategory && questionHasCategory) {
            score += 10;
          }
        }
        
        // MEDIUM PRIORITY: Regular keyword matches in question (score: 3 per match)
        const questionKeywordMatches = searchKeywords.filter((keyword: string) => 
          questionLower.includes(keyword)
        ).length;
        score += questionKeywordMatches * 3;
        
        // LOW PRIORITY: Keyword matches in answer (score: 1 per match)
        const answerKeywordMatches = searchKeywords.filter((keyword: string) => 
          answerLower.includes(keyword)
        ).length;
        score += answerKeywordMatches * 1;
        
        // PENALTY: Long answers get lower priority (avoid verbose FAQs)
        if (f.answer.length > 500) {
          score -= 2;
        }
        
        return { faq: f, score };
      });
      
      // Filter FAQs with score > 0 and sort by relevance score (highest first)
      filteredFaqs = faqsWithScores
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .map(item => item.faq);
      
      // FALLBACK: If no FAQs scored > 0, try simple keyword matching (prevents empty results)
      if (filteredFaqs.length === 0 && searchKeywords.length > 0) {
        console.log('[FAQ Search] No scored matches found, using fallback keyword matching');
        filteredFaqs = businessFaqs.filter(f => {
          const questionLower = f.question.toLowerCase();
          const answerLower = f.answer.toLowerCase();
          
          // Match at least one keyword
          return searchKeywords.some((keyword: string) => 
            questionLower.includes(keyword) || answerLower.includes(keyword)
          );
        });
      }
    }

    // Apply category filter if provided
    if (params.category) {
      filteredFaqs = filteredFaqs.filter(f => 
        f.category?.toLowerCase() === params.category.toLowerCase()
      );
    }

    console.log('[FAQ Search] Query:', params.search);
    console.log('[FAQ Search] Total business FAQs:', businessFaqs.length);
    console.log('[FAQ Search] Filtered results:', filteredFaqs.length);
    if (filteredFaqs.length > 0) {
      console.log('[FAQ Search] Matched questions:', filteredFaqs.map(f => f.question));
    }

    return {
      success: true,
      data: filteredFaqs.map(f => ({
        question: f.question,
        answer: f.answer,
        category: f.category
      })),
      message: filteredFaqs.length > 0 
        ? `Found ${filteredFaqs.length} relevant answers` 
        : 'No relevant information found'
    };
  }

  private static async handleCaptureLead(params: any, context: ToolExecutionContext, userMessage?: string, appointmentsEnabled: boolean = true) {
    const { name, email, phone, message } = params;

    // POST-SELECTION GUARD: Check if this is actually an appointment request
    // This is a safety net in case tool selection incorrectly chose capture_lead
    // BUT only apply this guard if appointments are actually enabled for this business
    if (userMessage && appointmentsEnabled) {
      const lowerMessage = userMessage.toLowerCase();
      
      // Check for appointment/scheduling intent
      const hasAppointmentIntent = /appointment|book|schedule|reschedule|available times|availability|slots|when can|meeting|consultation|visit|see you|come in|reserve|reservation/i.test(lowerMessage);
      
      // Check for time references that suggest appointment booking
      const hasTimeReference = /\d{1,2}\s*([:.]\s*\d{2})?\s*(am|pm|o'?clock)?|tomorrow|today|tonight|next week|this week|next month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|night|weekend|weekday/i.test(lowerMessage);
      
      if (hasAppointmentIntent || hasTimeReference) {
        console.log('[Lead Capture Guard] Detected appointment context in message, redirecting to appointment booking');
        return {
          success: false,
          error: 'Appointment context detected',
          message: 'It looks like you\'re trying to book an appointment! Let me help you find available times. What date and time works best for you?',
          redirect_to_appointments: true
        };
      }
    }

    // Load Smart Lead Training configuration to enforce required fields and phone validation
    let requiredFields: string[] = [];
    let phoneValidation: '10' | '12' | '8-12' | 'any' = '10'; // Default to 10 digits
    try {
      const widgetSettings = await storage.getWidgetSettings(context.businessAccountId);
      if (widgetSettings?.leadTrainingConfig) {
        const leadConfig = widgetSettings.leadTrainingConfig as any;
        if (leadConfig.fields && Array.isArray(leadConfig.fields)) {
          // Supported field IDs that can be captured by this tool
          const supportedFieldIds = ['name', 'email', 'phone', 'mobile', 'whatsapp'];
          
          requiredFields = leadConfig.fields
            .filter((f: any) => f && f.enabled === true && f.required === true)
            .map((f: any) => f.id)
            .filter((id: string) => supportedFieldIds.includes(id)); // Sanitize: only keep supported fields
          
          const rawRequiredFields = leadConfig.fields
            .filter((f: any) => f && f.enabled === true && f.required === true)
            .map((f: any) => f.id);
          
          const unsupportedFields = rawRequiredFields.filter((id: string) => !supportedFieldIds.includes(id));
          if (unsupportedFields.length > 0) {
            console.warn(`[Lead Validation] Ignoring unsupported required fields: ${unsupportedFields.join(', ')}`);
          }
          
          console.log(`[Lead Validation] Required fields from config: ${requiredFields.join(', ')}`);
          
          // Get phone validation setting from mobile or whatsapp field
          const mobileField = leadConfig.fields.find((f: any) => f.id === 'mobile' && f.enabled);
          const whatsappField = leadConfig.fields.find((f: any) => f.id === 'whatsapp' && f.enabled);
          if (mobileField?.phoneValidation) {
            phoneValidation = mobileField.phoneValidation;
          } else if (whatsappField?.phoneValidation) {
            phoneValidation = whatsappField.phoneValidation;
          }
          console.log(`[Lead Validation] Phone validation setting: ${phoneValidation}`);
        }
      }
    } catch (error) {
      console.error('[Lead Validation] Error loading leadTrainingConfig:', error);
    }
    
    // Validate phone number if provided
    if (phone && phone.trim()) {
      const cleanedPhone = phone.replace(/[^\d+]/g, '');
      const digitsOnly = cleanedPhone.replace(/\+/g, '');
      
      let isValidPhone = false;
      let expectedDigits = '';
      switch (phoneValidation) {
        case '10':
          isValidPhone = digitsOnly.length === 10;
          expectedDigits = '10';
          break;
        case '12':
          isValidPhone = digitsOnly.length === 12;
          expectedDigits = '12';
          break;
        case '8-12':
          isValidPhone = digitsOnly.length >= 8 && digitsOnly.length <= 12;
          expectedDigits = '8-12';
          break;
        case 'any':
          isValidPhone = digitsOnly.length >= 7 && digitsOnly.length <= 15;
          expectedDigits = 'a valid';
          break;
        default:
          isValidPhone = digitsOnly.length === 10;
          expectedDigits = '10';
      }
      
      if (!isValidPhone) {
        console.log(`[Lead Validation] Phone number rejected: ${phone} has ${digitsOnly.length} digits, expected ${expectedDigits}`);
        return {
          success: false,
          error: 'Invalid phone number',
          message: `The phone number provided has ${digitsOnly.length} digits. Please provide a valid ${expectedDigits === 'a valid' ? '' : expectedDigits + '-digit '}mobile number.`,
          validationError: true,
          phoneDigitsProvided: digitsOnly.length,
          phoneDigitsExpected: expectedDigits
        };
      }
      console.log(`[Lead Validation] Phone number accepted: ${phone} (${digitsOnly.length} digits)`);
    }

    // Check if a lead already exists for this conversation
    let lead;
    let isUpdate = false;
    
    if (context.conversationId) {
      const existingLead = await storage.getLeadByConversation(context.conversationId, context.businessAccountId);
      
      if (existingLead) {
        // Update existing lead with new information (merge fields) - progressive enrichment
        const updatedData: any = {};
        
        // Only update fields if new values are provided AND different from existing
        // This prevents redundant updates and duplicate LeadSquared syncs
        if (name && name.trim() && name.trim() !== existingLead.name) {
          updatedData.name = name.trim();
        }
        if (email && email.trim() && email.trim() !== existingLead.email) {
          updatedData.email = email.trim();
        }
        if (phone && phone.trim() && phone.trim() !== existingLead.phone) {
          updatedData.phone = phone.trim();
        }
        if (message && message !== existingLead.message) {
          updatedData.message = message;
        }
        
        // Check if there's actually new data to update
        if (Object.keys(updatedData).length === 0) {
          // No new data provided - return existing lead without DB write
          lead = existingLead;
          isUpdate = false; // Not really an update, just returning existing
          console.log(`[Lead Skip] No new data to update for lead ${existingLead.id}`);
        } else {
          lead = await storage.updateLead(existingLead.id, context.businessAccountId, updatedData);
          isUpdate = true;
          console.log(`[Lead Update] Updated existing lead ${existingLead.id} for conversation ${context.conversationId} with fields: ${Object.keys(updatedData).join(', ')}`);
          
          // CRITICAL: After updating, check if ALL required fields are now complete
          // Build field map from the UPDATED lead data (not just new params)
          const updatedFieldMap: Record<string, string | null> = {
            name: lead.name || null,
            email: lead.email || null,
            phone: lead.phone || null,
            mobile: lead.phone || null,  // phone satisfies mobile
            whatsapp: lead.phone || null // phone satisfies whatsapp
          };
          
          // Check if any required fields are still missing
          const missingFields = requiredFields.filter(fieldId => {
            const fieldValue = updatedFieldMap[fieldId];
            return !fieldValue || fieldValue.trim() === '';
          });
          
          if (missingFields.length > 0) {
            // Still have missing required fields - continue enrichment
            const fieldNames = missingFields.map(f => {
              if (f === 'mobile') return 'phone number';
              if (f === 'whatsapp') return 'WhatsApp number';
              return f;
            });
            
            console.log(`[Lead Update - Progressive] Lead ${lead.id} updated but still missing required fields: ${missingFields.join(', ')}`);
            
            // Auto-sync to LeadSquared (async, non-blocking) - only send changed fields
            // IMPORTANT: Only sync if we have at least phone OR email (LeadSquared rejects name-only leads)
            if (lead.phone || lead.email) {
              syncLeadToLeadSquared({
                id: lead.id,
                name: lead.name,
                email: lead.email,
                phone: lead.phone,
                leadsquaredLeadId: lead.leadsquaredLeadId
              }, context.businessAccountId, true, Object.keys(updatedData)).catch(err => console.error('[LeadSquared-Tool] Background sync error:', err));
            } else {
              console.log('[LeadSquared-Tool] Skipping sync - no phone or email yet (name-only leads not supported)');
            }
            
            // Update conversation title before continuing
            if (context.conversationId) {
              let newTitle = 'Anonymous';
              if (lead.name && lead.name.trim()) {
                newTitle = lead.name.trim();
              } else if (lead.phone && lead.phone.trim()) {
                newTitle = lead.phone.trim();
              } else if (lead.email && lead.email.trim()) {
                newTitle = lead.email.trim();
              }
              try {
                await storage.updateConversationTitle(context.conversationId, context.businessAccountId, newTitle);
              } catch (error) {
                console.error('[Lead Update] Error updating conversation title:', error);
              }
            }
            
            return {
              success: true,
              data: { leadId: lead.id, saved: true, partialLead: true, missingFields },
              message: `Thanks! May I also have your ${fieldNames.join(' and ')}?`
            };
          } else {
            // All required fields are now complete after update - sync the complete lead
            console.log(`[Lead Update - Complete] Lead ${lead.id} now has all required fields, syncing to LeadSquared`);
            
            // Auto-sync to LeadSquared (async, non-blocking) - only send changed fields
            // IMPORTANT: Only sync if we have at least phone OR email (LeadSquared rejects name-only leads)
            if (lead.phone || lead.email) {
              syncLeadToLeadSquared({
                id: lead.id,
                name: lead.name,
                email: lead.email,
                phone: lead.phone,
                leadsquaredLeadId: lead.leadsquaredLeadId,
                sourceUrl: lead.sourceUrl
              }, context.businessAccountId, true, Object.keys(updatedData)).catch(err => console.error('[LeadSquared-Tool] Background sync error:', err));
            } else {
              console.log('[LeadSquared-Tool] Skipping sync - no phone or email yet (name-only leads not supported)');
            }
          }
          // Continue to title update and final return (with allRequiredFieldsCollected flag)
        }
      } else {
        // Creating NEW lead - INSTANT PROGRESSIVE CAPTURE: Save partial leads immediately
        // Build field mapping from provided params
        // Note: phone parameter satisfies phone/mobile/whatsapp (all are phone numbers)
        const providedPhone = phone ? phone.trim() : null;
        const fieldMap: Record<string, string | null> = {
          name: name ? name.trim() : null,
          email: email ? email.trim() : null,
          phone: providedPhone,
          mobile: providedPhone, // phone satisfies mobile requirement
          whatsapp: providedPhone // phone satisfies whatsapp requirement
        };

        // First check: At least ONE field must be provided (prevent blank leads)
        const hasAnyData = (name && name.trim()) || (email && email.trim()) || (phone && phone.trim());
        if (!hasAnyData) {
          console.log(`[Lead Validation] Cannot create lead - no contact information provided`);
          return {
            success: false,
            error: 'No contact information provided',
            message: 'To save your information, I need at least your name, email, or phone number. Could you please share that with me?'
          };
        }

        // INSTANT PROGRESSIVE CAPTURE: Create the lead IMMEDIATELY with whatever data we have
        // Even if required fields are missing, we save the partial lead to prevent data loss
        lead = await storage.createLead({
          businessAccountId: context.businessAccountId,
          name: name || null,
          email: email || null,
          phone: phone || null,
          message: message || 'Via Chat',
          city: context.visitorCity || null,
          conversationId: context.conversationId
        });
        console.log(`[Lead Create - Progressive] Created partial lead ${lead.id} for conversation ${context.conversationId} with: ${[name && 'name', email && 'email', phone && 'phone'].filter(Boolean).join(', ')} city: ${context.visitorCity || 'unknown'}`);
        
        // Auto-sync to LeadSquared (async, non-blocking)
        // IMPORTANT: Only sync if we have at least phone OR email (LeadSquared rejects name-only leads)
        if (phone || email) {
          syncLeadToLeadSquared({
            id: lead.id,
            name: name || null,
            email: email || null,
            phone: phone || null
          }, context.businessAccountId, false).catch(err => console.error('[LeadSquared-Tool] Background sync error:', err));
        } else {
          console.log('[LeadSquared-Tool] Skipping new lead sync - no phone or email yet (name-only leads not supported)');
        }

        // After creating the lead, check if required fields are still missing
        const missingFields = requiredFields.filter(fieldId => {
          const fieldValue = fieldMap[fieldId];
          return !fieldValue || fieldValue.trim() === '';
        });

        if (missingFields.length > 0) {
          // Lead is SAVED, but continue asking for required fields to enrich it
          const fieldNames = missingFields.map(f => {
            if (f === 'mobile') return 'phone number';
            if (f === 'whatsapp') return 'WhatsApp number';
            return f;
          });
          
          console.log(`[Lead Progressive] Lead ${lead.id} saved but missing required fields: ${missingFields.join(', ')}, will continue enrichment`);
          return {
            success: true,
            data: { leadId: lead.id, saved: true, partialLead: true, missingFields },
            message: `Thanks! May I also have your ${fieldNames.join(' and ')}?`
          };
        }
      }
    } else {
      // No conversation ID - INSTANT PROGRESSIVE CAPTURE: Save partial leads immediately
      // First check: At least ONE field must be provided (prevent blank leads)
      const hasAnyData = (name && name.trim()) || (email && email.trim()) || (phone && phone.trim());
      if (!hasAnyData) {
        console.log(`[Lead Validation] Cannot create lead - no contact information provided`);
        return {
          success: false,
          error: 'No contact information provided',
          message: 'To save your information, I need at least your name, email, or phone number. Could you please share that with me?'
        };
      }

      // Build field mapping from provided params
      // Note: phone parameter satisfies phone/mobile/whatsapp (all are phone numbers)
      const providedPhone = phone ? phone.trim() : null;
      const fieldMap: Record<string, string | null> = {
        name: name ? name.trim() : null,
        email: email ? email.trim() : null,
        phone: providedPhone,
        mobile: providedPhone, // phone satisfies mobile requirement
        whatsapp: providedPhone // phone satisfies whatsapp requirement
      };

      // INSTANT PROGRESSIVE CAPTURE: Create the lead IMMEDIATELY with whatever data we have
      // Even if required fields are missing, we save the partial lead to prevent data loss
      lead = await storage.createLead({
        businessAccountId: context.businessAccountId,
        name: name || null,
        email: email || null,
        phone: phone || null,
        message: message || 'Via Chat',
        city: context.visitorCity || null,
        conversationId: null
      });
      console.log(`[Lead Create - Progressive] Created partial lead ${lead.id} without conversation with: ${[name && 'name', email && 'email', phone && 'phone'].filter(Boolean).join(', ')} city: ${context.visitorCity || 'unknown'}`);
      
      // Auto-sync to LeadSquared (async, non-blocking)
      // IMPORTANT: Only sync if we have at least phone OR email (LeadSquared rejects name-only leads)
      if (phone || email) {
        syncLeadToLeadSquared({
          id: lead.id,
          name: name || null,
          email: email || null,
          phone: phone || null
        }, context.businessAccountId, false).catch(err => console.error('[LeadSquared-Tool] Background sync error:', err));
      } else {
        console.log('[LeadSquared-Tool] Skipping new lead sync - no phone or email yet (name-only leads not supported)');
      }

      // After creating the lead, check if required fields are still missing
      const missingFields = requiredFields.filter(fieldId => {
        const fieldValue = fieldMap[fieldId];
        return !fieldValue || fieldValue.trim() === '';
      });

      if (missingFields.length > 0) {
        // Lead is SAVED, but continue asking for required fields to enrich it
        const fieldNames = missingFields.map(f => {
          if (f === 'mobile') return 'phone number';
          if (f === 'whatsapp') return 'WhatsApp number';
          return f;
        });
        
        console.log(`[Lead Progressive] Lead ${lead.id} saved but missing required fields: ${missingFields.join(', ')}, will continue enrichment`);
        return {
          success: true,
          data: { leadId: lead.id, saved: true, partialLead: true, missingFields },
          message: `Thanks! May I also have your ${fieldNames.join(' and ')}?`
        };
      }
    }

    // Update conversation title based on priority: name > phone > email
    if (context.conversationId) {
      let newTitle = 'Anonymous';
      
      // Use updated lead data for title
      if (lead.name && lead.name.trim()) {
        newTitle = lead.name.trim();
      } else if (lead.phone && lead.phone.trim()) {
        newTitle = lead.phone.trim();
      } else if (lead.email && lead.email.trim()) {
        newTitle = lead.email.trim();
      }
      
      try {
        await storage.updateConversationTitle(context.conversationId, context.businessAccountId, newTitle);
        console.log(`[Lead Capture] Updated conversation ${context.conversationId} title to: ${newTitle}`);
      } catch (error) {
        console.error('[Lead Capture] Error updating conversation title:', error);
      }
    }

    // Extract topics of interest from conversation asynchronously (don't block lead capture)
    if (context.conversationId && lead) {
      updateLeadWithTopics(lead.id, context.businessAccountId, context.conversationId)
        .catch(err => console.error('[Lead Capture] Topic extraction failed:', err));
    }

    // All required fields collected - tell AI to answer the original question now
    // Include a message to guide the AI to respond helpfully
    return {
      success: true,
      data: { leadId: lead.id, saved: true, allRequiredFieldsCollected: true },
      message: "Thank you! I've saved your contact information. Now let me help you with your question."
    };
  }

  private static async handleListAvailableSlots(params: any, context: ToolExecutionContext) {
    console.log('[Appointments] list_available_slots called with params:', JSON.stringify(params));
    
    // Check if appointment booking is enabled
    const widgetSettings = await storage.getWidgetSettings(context.businessAccountId);
    console.log('[Appointments] Booking enabled:', widgetSettings?.appointmentBookingEnabled);
    
    if (widgetSettings && widgetSettings.appointmentBookingEnabled === 'false') {
      return {
        success: true,
        data: { slots: {}, total: 0 },
        message: 'We are not currently accepting appointments. Please contact us directly for assistance.'
      };
    }

    const durationMinutes = params.duration_minutes || 30;
    
    const nowIST = toZonedTime(new Date(), IST_TIMEZONE);
    const today = startOfDay(nowIST);
    const startDate = params.start_date ? startOfDay(toZonedTime(parseISO(params.start_date), IST_TIMEZONE)) : today;
    const endDate = params.end_date ? endOfDay(toZonedTime(parseISO(params.end_date), IST_TIMEZONE)) : endOfDay(addDays(startDate, 6));
    
    console.log('[Appointments] Date range:', { 
      startDate: format(startDate, 'yyyy-MM-dd'), 
      endDate: format(endDate, 'yyyy-MM-dd') 
    });
    
    const [scheduleTemplates, overrides, existingAppointments] = await Promise.all([
      storage.getScheduleTemplates(context.businessAccountId),
      storage.getSlotOverridesForRange(context.businessAccountId, startDate, endDate),
      storage.getAppointmentsForRange(context.businessAccountId, startDate, endDate),
    ]);

    console.log('[Appointments] Found:', {
      scheduleTemplates: scheduleTemplates.length,
      overrides: overrides.length,
      appointments: existingAppointments.length
    });

    if (scheduleTemplates.length > 0) {
      console.log('[Appointments] Schedule templates:', scheduleTemplates.map(t => ({
        day: t.dayOfWeek,
        time: `${t.startTime}-${t.endTime}`,
        duration: t.slotDurationMinutes,
        active: t.isActive
      })));
    }

    if (scheduleTemplates.length === 0 && overrides.length === 0) {
      return {
        success: true,
        data: { slots: {}, total: 0 },
        message: 'No availability schedule has been configured yet. Please contact us directly to schedule an appointment.'
      };
    }

    const templatesByDay = new Map<number, typeof scheduleTemplates>();
    let activeCount = 0;
    scheduleTemplates.forEach(template => {
      const day = parseInt(template.dayOfWeek.toString());
      if (!templatesByDay.has(day)) {
        templatesByDay.set(day, []);
      }
      if (template.isActive === 'true') {
        templatesByDay.get(day)!.push(template);
        activeCount++;
      }
    });
    
    console.log('[Appointments] Active templates:', activeCount, 'Days with schedules:', Array.from(templatesByDay.keys()));

    const overridesMap = new Map<string, typeof overrides>();
    overrides.forEach(override => {
      const key = `${format(new Date(override.slotDate), 'yyyy-MM-dd')}_${override.slotTime}`;
      if (!overridesMap.has(key)) {
        overridesMap.set(key, []);
      }
      overridesMap.get(key)!.push(override);
    });

    const appointmentsMap = new Map<string, typeof existingAppointments>();
    existingAppointments.forEach(appt => {
      if (appt.status !== 'cancelled') {
        const key = `${format(new Date(appt.appointmentDate), 'yyyy-MM-dd')}_${appt.appointmentTime}`;
        if (!appointmentsMap.has(key)) {
          appointmentsMap.set(key, []);
        }
        appointmentsMap.get(key)!.push(appt);
      }
    });

    const availableSlots: Record<string, string[]> = {};
    let currentDate = new Date(startDate);
    let totalSlots = 0;

    while (isBefore(currentDate, endDate) || currentDate.getTime() === endDate.getTime()) {
      const dayOfWeek = currentDate.getDay();
      const dateKey = format(currentDate, 'yyyy-MM-dd');
      const daySlots: string[] = [];

      // Check if entire day is blocked via all-day override
      const allDayBlocks = overrides.filter(o => 
        format(new Date(o.slotDate), 'yyyy-MM-dd') === dateKey && 
        o.isAllDay === 'true' && 
        o.isAvailable === 'false'
      );
      
      // Skip this entire day if it has an all-day block
      if (allDayBlocks.length > 0) {
        currentDate = addDays(currentDate, 1);
        continue;
      }

      const templates = templatesByDay.get(dayOfWeek) || [];
      for (const template of templates) {
        const slotDuration = parseInt(template.slotDurationMinutes.toString());
        const [startHour, startMin] = template.startTime.split(':').map(Number);
        const [endHour, endMin] = template.endTime.split(':').map(Number);
        
        let slotTime = startHour * 60 + startMin;
        const endTime = endHour * 60 + endMin;

        while (slotTime + slotDuration <= endTime) {
          const hour = Math.floor(slotTime / 60);
          const min = slotTime % 60;
          const timeStr = `${hour.toString().padStart(2, '0')}:${min.toString().padStart(2, '0')}`;
          const slotKey = `${dateKey}_${timeStr}`;
          
          const overridesForSlot = overridesMap.get(slotKey) || [];
          const isBlocked = overridesForSlot.some(o => o.isAvailable === 'false');
          const appointmentsForSlot = appointmentsMap.get(slotKey) || [];
          const isBooked = appointmentsForSlot.length > 0;

          if (!isBlocked && !isBooked && !daySlots.includes(timeStr)) {
            daySlots.push(timeStr);
          }

          slotTime += slotDuration;
        }
      }

      overridesMap.forEach((overrideList, key) => {
        if (key.startsWith(dateKey)) {
          overrideList.forEach(override => {
            if (override.isAvailable === 'true') {
              const slotKey = `${dateKey}_${override.slotTime}`;
              const appointmentsForSlot = appointmentsMap.get(slotKey) || [];
              const isBooked = appointmentsForSlot.length > 0;
              
              if (!isBooked && !daySlots.includes(override.slotTime)) {
                daySlots.push(override.slotTime);
              }
            }
          });
        }
      });

      if (daySlots.length > 0) {
        daySlots.sort();
        
        // Filter out past slots if the date is today
        const isToday = format(currentDate, 'yyyy-MM-dd') === format(nowIST, 'yyyy-MM-dd');
        let filteredSlots = daySlots;
        
        if (isToday) {
          const currentTimeMinutes = nowIST.getHours() * 60 + nowIST.getMinutes();
          filteredSlots = daySlots.filter(slot => {
            const [hour, min] = slot.split(':').map(Number);
            const slotMinutes = hour * 60 + min;
            return slotMinutes > currentTimeMinutes;
          });
        }
        
        if (filteredSlots.length > 0) {
          availableSlots[dateKey] = filteredSlots;
          totalSlots += filteredSlots.length;
        }
      }

      currentDate = addDays(currentDate, 1);
    }

    const nextAvailableDate = Object.keys(availableSlots).sort()[0];

    return {
      success: true,
      data: {
        slots: availableSlots,
        total: totalSlots,
        next_available_date: nextAvailableDate || null,
        duration_minutes: durationMinutes
      },
      message: totalSlots > 0 
        ? `Found ${totalSlots} available time slot(s) across ${Object.keys(availableSlots).length} day(s)` 
        : 'No available slots found in the requested date range. Please try different dates or contact us directly.'
    };
  }

  private static async handleBookAppointment(params: any, context: ToolExecutionContext) {
    // Check if appointment booking is enabled
    const widgetSettings = await storage.getWidgetSettings(context.businessAccountId);
    if (widgetSettings && widgetSettings.appointmentBookingEnabled === 'false') {
      return {
        success: false,
        error: 'Appointments are disabled',
        message: 'We are not currently accepting appointments. Please contact us directly for assistance.'
      };
    }

    const { patient_name, patient_phone, patient_email, appointment_date, appointment_time, duration_minutes, notes } = params;

    // Basic validation - ensure name and phone are provided
    if (!patient_name || patient_name.trim().length < 2) {
      return {
        success: false,
        error: 'Your Name is required',
        message: 'I need your name to complete the booking. May I have your name please?'
      };
    }

    if (!patient_phone || patient_phone.replace(/\D/g, '').length < 10) {
      return {
        success: false,
        error: 'Your Mobile Number is required',
        message: 'I need your phone number to complete the booking. What\'s the best number to reach you?'
      };
    }

    const appointmentDateTime = toZonedTime(parseISO(appointment_date), IST_TIMEZONE);
    const nowIST = toZonedTime(new Date(), IST_TIMEZONE);
    const todayIST = startOfDay(nowIST);
    
    if (isBefore(appointmentDateTime, todayIST)) {
      return {
        success: false,
        error: 'Cannot book appointments in the past',
        message: 'I cannot book appointments for past dates. Please choose a future date.'
      };
    }

    const [scheduleTemplates, overrides, existingAppointments] = await Promise.all([
      storage.getScheduleTemplates(context.businessAccountId),
      storage.getSlotOverridesForRange(context.businessAccountId, appointmentDateTime, appointmentDateTime),
      storage.getAppointmentsForRange(context.businessAccountId, appointmentDateTime, appointmentDateTime),
    ]);

    const slotKey = `${format(appointmentDateTime, 'yyyy-MM-dd')}_${appointment_time}`;
    const conflictingAppointments = existingAppointments.filter(
      appt => appt.status !== 'cancelled' && appt.appointmentTime === appointment_time
    );

    if (conflictingAppointments.length > 0) {
      return {
        success: false,
        error: 'Time slot already booked',
        message: 'I\'m sorry, but this time slot has just been booked. Let me show you other available times.'
      };
    }

    const dayOfWeek = appointmentDateTime.getDay();
    const dateKey = format(appointmentDateTime, 'yyyy-MM-dd');
    
    const relevantOverrides = overrides.filter(o => {
      const overrideDateKey = format(new Date(o.slotDate), 'yyyy-MM-dd');
      return overrideDateKey === dateKey && o.slotTime === appointment_time;
    });

    const isBlockedByOverride = relevantOverrides.some(o => o.isAvailable === 'false');
    if (isBlockedByOverride) {
      return {
        success: false,
        error: 'Time slot not available',
        message: 'I\'m sorry, but this time slot is not available. Please choose another time.'
      };
    }

    const isAddedByOverride = relevantOverrides.some(o => o.isAvailable === 'true');
    
    if (!isAddedByOverride) {
      const dayTemplates = scheduleTemplates.filter(
        t => parseInt(t.dayOfWeek.toString()) === dayOfWeek && t.isActive === 'true'
      );

      let isWithinSchedule = false;
      for (const template of dayTemplates) {
        const [startHour, startMin] = template.startTime.split(':').map(Number);
        const [endHour, endMin] = template.endTime.split(':').map(Number);
        const [apptHour, apptMin] = appointment_time.split(':').map(Number);
        
        const startMinutes = startHour * 60 + startMin;
        const endMinutes = endHour * 60 + endMin;
        const apptMinutes = apptHour * 60 + apptMin;

        if (apptMinutes >= startMinutes && apptMinutes < endMinutes) {
          isWithinSchedule = true;
          break;
        }
      }

      if (!isWithinSchedule) {
        return {
          success: false,
          error: 'Time slot outside business hours',
          message: 'I\'m sorry, but this time is outside our regular hours. Please check available slots.'
        };
      }
    }

    // Check if a lead already exists for this conversation (from auto-capture)
    let lead = context.conversationId 
      ? await storage.getLeadByConversation(context.conversationId, context.businessAccountId)
      : undefined;
    
    const appointmentMessage = notes || `Booked appointment for ${format(appointmentDateTime, 'MMMM d, yyyy')} at ${appointment_time}`;
    
    if (lead) {
      // Update existing lead with appointment info and any missing fields
      await storage.updateLead(lead.id, context.businessAccountId, {
        name: patient_name,
        phone: patient_phone,
        email: patient_email || lead.email,
        message: appointmentMessage,
      });
      lead = { ...lead, name: patient_name, phone: patient_phone, email: patient_email || lead.email };
    } else {
      // Create new lead if none exists
      lead = await storage.createLead({
        businessAccountId: context.businessAccountId,
        conversationId: context.conversationId || null,
        name: patient_name,
        email: patient_email || null,
        phone: patient_phone,
        city: context.visitorCity || null,
        message: appointmentMessage,
      });
    }
    
    // Auto-sync to LeadSquared (async, non-blocking)
    syncLeadToLeadSquared({
      id: lead.id,
      name: patient_name,
      email: patient_email || null,
      phone: patient_phone
    }, context.businessAccountId, false).catch(err => console.error('[LeadSquared-Tool] Background sync error:', err));

    // Then create the appointment linked to the lead
    const appointment = await storage.createAppointment({
      businessAccountId: context.businessAccountId,
      conversationId: context.conversationId || null,
      leadId: lead.id,
      patientName: patient_name,
      patientPhone: patient_phone,
      patientEmail: patient_email || null,
      appointmentDate: appointmentDateTime,
      appointmentTime: appointment_time,
      durationMinutes: duration_minutes ? duration_minutes.toString() : '30',
      status: 'confirmed',
      notes: notes || null,
      cancellationReason: null,
    });

    const formattedDate = format(appointmentDateTime, 'EEEE, MMMM d, yyyy');
    const [hour, min] = appointment_time.split(':').map(Number);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const displayHour = hour > 12 ? hour - 12 : (hour === 0 ? 12 : hour);
    const formattedTime = `${displayHour}:${min.toString().padStart(2, '0')} ${ampm}`;

    return {
      success: true,
      data: { appointmentId: appointment.id },
      message: `Perfect! I've booked your appointment for ${formattedDate} at ${formattedTime}. You'll receive a confirmation shortly. See you then, ${patient_name}!`
    };
  }

  private static async handleGetJourneyProgress(context: ToolExecutionContext) {
    if (!context.conversationId) {
      return {
        success: false,
        error: 'No conversation ID provided'
      };
    }

    // Import journey service
    const { journeyService } = await import('./journeyService');
    
    // Get current journey state
    const journeyState = await journeyService.getJourneyState(context.conversationId);
    
    if (!journeyState || journeyState.completed) {
      return {
        success: true,
        data: {
          active: false,
          message: 'No active journey'
        }
      };
    }

    // Get journey details
    const journey = await storage.getJourney(journeyState.journeyId, context.businessAccountId);
    const allSteps = await storage.getJourneySteps(journeyState.journeyId);
    const sortedSteps = allSteps.sort((a, b) => Number(a.stepOrder) - Number(b.stepOrder));
    
    // Get current step
    const currentStep = sortedSteps[journeyState.currentStepIndex];
    
    // Build collected answers map
    const collectedAnswers: any = {};
    for (const [stepId, answer] of Array.from(journeyState.responses.entries())) {
      const step = sortedSteps.find(s => s.id === stepId);
      if (step) {
        collectedAnswers[step.questionText || 'Unknown'] = answer;
      }
    }
    
    // Get remaining required steps
    const remainingSteps = sortedSteps.slice(journeyState.currentStepIndex);
    const requiredRemaining = remainingSteps.filter(s => s.isRequired === 'true').map(s => ({
      id: s.id,
      question: s.questionText,
      order: s.stepOrder
    }));

    return {
      success: true,
      data: {
        active: true,
        journeyName: journey?.name || 'Unknown Journey',
        currentStep: currentStep ? {
          id: currentStep.id,
          question: currentStep.questionText,
          required: currentStep.isRequired === 'true',
          alreadyAsked: journeyState.firstQuestionShownAsGreeting && journeyState.currentStepIndex === 0
        } : null,
        collectedAnswers,
        requiredStepsRemaining: requiredRemaining,
        totalSteps: sortedSteps.length,
        completedSteps: journeyState.currentStepIndex,
        progress: `${journeyState.currentStepIndex}/${sortedSteps.length}`
      }
    };
  }

  private static async handleCompleteJourney(params: any, context: ToolExecutionContext) {
    const { summary } = params;

    if (!context.conversationId) {
      return {
        success: false,
        error: 'No conversation ID provided'
      };
    }

    // Import journey service
    const { journeyService } = await import('./journeyService');

    // Get current journey state
    const journeyState = await journeyService.getJourneyState(context.conversationId);
    
    if (!journeyState || journeyState.completed) {
      return {
        success: false,
        error: 'No active journey to complete'
      };
    }

    // Validate that all required fields are collected
    const allSteps = await storage.getJourneySteps(journeyState.journeyId);
    const requiredSteps = allSteps.filter(s => s.isRequired === 'true');
    const missingRequired = requiredSteps.filter(s => !journeyState.responses.has(s.id));

    if (missingRequired.length > 0) {
      const missingQuestions = missingRequired.map(s => s.questionText).join(', ');
      return {
        success: false,
        error: `Cannot complete journey: Missing required fields: ${missingQuestions}`
      };
    }

    // Mark journey as completed
    await journeyService.completeJourney(context.conversationId);

    console.log(`[Journey] Completed: ${summary}`);

    return {
      success: true,
      message: `Journey completed successfully! ${summary}`
    };
  }

  private static async handleRecordCurrentJourneyAnswer(params: any, context: ToolExecutionContext) {
    const { answer } = params;

    if (!context.conversationId) {
      return {
        success: false,
        error: 'No conversation ID provided'
      };
    }

    if (!answer) {
      return {
        success: false,
        error: 'Missing required parameter: answer'
      };
    }

    // Import journey service and database
    const { journeyService } = await import('./journeyService');
    const { db } = await import('../db');
    const { journeyResponses } = await import('../../shared/schema');

    // Get current journey state
    const journeyState = await journeyService.getJourneyState(context.conversationId);
    
    if (!journeyState || journeyState.completed) {
      return {
        success: false,
        error: 'No active journey to record answer for'
      };
    }

    // Get all steps to find current step
    const allSteps = await storage.getJourneySteps(journeyState.journeyId);
    const sortedSteps = allSteps.sort((a, b) => Number(a.stepOrder) - Number(b.stepOrder));
    const currentStep = sortedSteps[journeyState.currentStepIndex];

    if (!currentStep) {
      return {
        success: false,
        error: 'No current step found'
      };
    }

    const step_id = currentStep.id;

    console.log(`[Journey] Recording answer for current step: ${step_id} (${currentStep.questionText})`);

    // Store answer in memory
    journeyState.responses.set(step_id, answer);

    // Store answer in database
    try {
      await db.insert(journeyResponses).values({
        sessionId: journeyState.sessionId,
        journeyId: journeyState.journeyId,
        conversationId: context.conversationId,
        stepId: step_id,
        response: answer,
      });
    } catch (error: any) {
      // Ignore duplicate key errors - question already answered
      if (!error.message?.includes('duplicate')) {
        throw error;
      }
    }

    // Advance to next step for form journeys and include next step data
    if (journeyState.journeyType === 'form') {
      journeyState.currentStepIndex++;
      
      // Check if journey is complete
      if (journeyState.currentStepIndex >= sortedSteps.length) {
        journeyState.completed = true;
        return {
          success: true,
          message: `Recorded answer: "${answer}"`,
          journeyCompleted: true
        };
      }
      
      // Get next form step data
      const nextStep = sortedSteps[journeyState.currentStepIndex];
      let options: string[] | undefined;
      if ((nextStep.questionType === 'radio' || nextStep.questionType === 'dropdown') && nextStep.multipleChoiceOptions) {
        try {
          options = JSON.parse(nextStep.multipleChoiceOptions);
        } catch (e) {
          console.error('[Journey] Failed to parse choice options:', e);
        }
      }
      
      return {
        success: true,
        message: `Recorded answer: "${answer}"`,
        nextFormStep: {
          stepId: nextStep.id,
          questionText: nextStep.questionText,
          questionType: nextStep.questionType || 'text',
          isRequired: nextStep.isRequired === 'true',
          options,
          placeholder: nextStep.placeholderText || undefined,
          stepType: nextStep.toolTrigger || undefined,
        }
      };
    }

    return {
      success: true,
      message: `Recorded answer: "${answer}"`
    };
  }

  private static async handleSkipCurrentJourneyStep(params: any, context: ToolExecutionContext) {
    const { reason } = params;

    if (!context.conversationId) {
      return {
        success: false,
        error: 'No conversation ID provided'
      };
    }

    if (!reason) {
      return {
        success: false,
        error: 'Missing required parameter: reason'
      };
    }

    // Import journey service
    const { journeyService } = await import('./journeyService');

    // Get current journey state
    const journeyState = await journeyService.getJourneyState(context.conversationId);
    
    if (!journeyState || journeyState.completed) {
      return {
        success: false,
        error: 'No active journey'
      };
    }

    // Get all steps to find current step
    const allSteps = await storage.getJourneySteps(journeyState.journeyId);
    const sortedSteps = allSteps.sort((a, b) => Number(a.stepOrder) - Number(b.stepOrder));
    const currentStep = sortedSteps[journeyState.currentStepIndex];

    if (!currentStep) {
      return {
        success: false,
        error: 'No current step found'
      };
    }

    const step_id = currentStep.id;

    console.log(`[Journey] Skipping current step: ${step_id} (${currentStep.questionText}) - Reason: ${reason}`);

    // Mark as skipped in memory
    journeyState.responses.set(step_id, `[SKIPPED: ${reason}]`);

    return {
      success: true,
      message: `Skipped step: ${reason}`
    };
  }
}
