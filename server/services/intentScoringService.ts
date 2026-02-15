import { db } from "../db";
import { behaviorEvents, intentScores } from "@shared/schema";
import { eq, and, desc, gte, sql } from "drizzle-orm";

interface ScoringWeights {
  pageView: number;
  productView: number;
  scrollDepth50: number;
  scrollDepth75: number;
  click: number;
  addToCart: number;
  returnVisit: number;
  dwellTime30: number;
  dwellTime60: number;
}

const DEFAULT_WEIGHTS: ScoringWeights = {
  pageView: 5,
  productView: 10,
  scrollDepth50: 5,
  scrollDepth75: 10,
  click: 15,
  addToCart: 25,
  returnVisit: 20,
  dwellTime30: 10,
  dwellTime60: 20
};

export interface IntentScore {
  score: number;
  level: 'low' | 'medium' | 'high' | 'very_high';
  signals: {
    pageViews: number;
    productViews: number;
    scrollEvents: number;
    clicks: number;
    returnVisits: number;
    avgDwellTime: number;
  };
}

export async function calculateIntentScore(
  businessAccountId: string,
  visitorSessionId: string,
  weights: ScoringWeights = DEFAULT_WEIGHTS
): Promise<IntentScore> {
  
  const cutoffTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
  
  const events = await db.query.behaviorEvents.findMany({
    where: and(
      eq(behaviorEvents.businessAccountId, businessAccountId),
      eq(behaviorEvents.visitorSessionId, visitorSessionId),
      sql`${behaviorEvents.occurredAt} >= ${cutoffTime}`
    ),
    orderBy: [desc(behaviorEvents.occurredAt)]
  });

  let score = 0;
  const signals = {
    pageViews: 0,
    productViews: 0,
    scrollEvents: 0,
    clicks: 0,
    returnVisits: 0,
    avgDwellTime: 0
  };

  const dwellTimes: number[] = [];

  for (const event of events) {
    switch (event.eventType) {
      case 'page_view':
        signals.pageViews++;
        score += weights.pageView;
        break;

      case 'product_view':
        signals.productViews++;
        score += weights.productView;
        break;

      case 'scroll':
        signals.scrollEvents++;
        const metadataScroll = event.metadata as any;
        // Check both depth (milestone events) and maxScrollDepth (page exit events)
        const depth = (metadataScroll?.depth || metadataScroll?.maxScrollDepth) as number | undefined;
        if (depth && depth >= 75) {
          score += weights.scrollDepth75;
        } else if (depth && depth >= 50) {
          score += weights.scrollDepth50;
        }
        break;

      case 'click':
        signals.clicks++;
        score += weights.click;
        break;

      case 'add_to_cart':
        score += weights.addToCart;
        break;

      case 'return_visit':
        signals.returnVisits++;
        score += weights.returnVisit;
        break;

      case 'dwell_time':
      case 'page_exit':
        const metadataDwell = event.metadata as any;
        // Check both timeOnPage and seconds for compatibility
        const timeOnPage = (metadataDwell?.timeOnPage || metadataDwell?.seconds) as number | undefined;
        if (timeOnPage && timeOnPage > 0) {
          dwellTimes.push(timeOnPage);
          if (timeOnPage >= 60) {
            score += weights.dwellTime60;
          } else if (timeOnPage >= 30) {
            score += weights.dwellTime30;
          }
        }
        break;
    }
  }

  if (dwellTimes.length > 0) {
    signals.avgDwellTime = Math.round(dwellTimes.reduce((a, b) => a + b, 0) / dwellTimes.length);
  }

  let level: 'low' | 'medium' | 'high' | 'very_high';
  if (score >= 100) {
    level = 'very_high';
  } else if (score >= 60) {
    level = 'high';
  } else if (score >= 30) {
    level = 'medium';
  } else {
    level = 'low';
  }

  return { score, level, signals };
}

export async function updateIntentScore(
  businessAccountId: string,
  visitorSessionId: string,
  productId?: string
): Promise<{ score: number; level: string; previousScore: number; scoreDelta: number }> {
  
  const existingScore = await db.query.intentScores.findFirst({
    where: and(
      eq(intentScores.businessAccountId, businessAccountId),
      eq(intentScores.visitorSessionId, visitorSessionId),
      productId ? eq(intentScores.productId, productId) : sql`product_id IS NULL`
    ),
    orderBy: [desc(intentScores.lastUpdated)]
  });

  const intentData = await calculateIntentScore(businessAccountId, visitorSessionId);
  
  const scoreData = {
    businessAccountId,
    visitorSessionId,
    productId: productId || null,
    score: intentData.score.toString(),
    signals: intentData.signals
  };

  if (existingScore) {
    await db.update(intentScores)
      .set({
        score: scoreData.score,
        signals: scoreData.signals,
        lastUpdated: new Date()
      })
      .where(eq(intentScores.id, existingScore.id));
  } else {
    await db.insert(intentScores).values(scoreData);
  }

  const previousScore = existingScore ? parseFloat(existingScore.score) : 0;
  const scoreDelta = intentData.score - previousScore;

  return {
    score: intentData.score,
    level: intentData.level,
    previousScore,
    scoreDelta
  };
}

export async function getIntentScore(
  businessAccountId: string,
  visitorSessionId: string,
  productId?: string
) {
  return await db.query.intentScores.findFirst({
    where: and(
      eq(intentScores.businessAccountId, businessAccountId),
      eq(intentScores.visitorSessionId, visitorSessionId),
      productId ? eq(intentScores.productId, productId) : sql`product_id IS NULL`
    ),
    orderBy: [desc(intentScores.lastUpdated)]
  });
}

export async function shouldTriggerDiscount(
  businessAccountId: string,
  visitorSessionId: string,
  thresholdScore: number = 60
): Promise<boolean> {
  const scoreData = await getIntentScore(businessAccountId, visitorSessionId);
  
  if (!scoreData) {
    return false;
  }

  const score = parseFloat(scoreData.score);
  
  let level: 'low' | 'medium' | 'high' | 'very_high';
  if (score >= 100) {
    level = 'very_high';
  } else if (score >= 60) {
    level = 'high';
  } else if (score >= 30) {
    level = 'medium';
  } else {
    level = 'low';
  }
  
  return score >= thresholdScore && level !== 'low';
}
