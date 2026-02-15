# AI Chroney

## Overview
AI Chroney is a full-stack application built with React (Vite) frontend and Express.js backend. It features AI-powered workspace functionality with integrations for Shopify, WooCommerce, and more. Uses PostgreSQL with Drizzle ORM and pgvector for database operations.

## Project Architecture
- **Frontend**: React 18 with TypeScript, Vite bundler, Tailwind CSS, Radix UI components
- **Backend**: Express.js with TypeScript (tsx), served on port 5000
- **Database**: PostgreSQL (Neon serverless) with Drizzle ORM and pgvector extension
- **Schema**: Defined in `shared/schema.ts`, managed via `drizzle-kit push`
- **Build**: Vite for frontend, esbuild for server bundling

## Project Structure
```
client/          - React frontend (Vite)
  src/           - React components, pages, hooks
  public/        - Static assets
server/          - Express backend
  routes/        - API routes
  services/      - Business logic services
  db.ts          - Database connection
  index.ts       - Server entry point
shared/          - Shared types and schema
  schema.ts      - Drizzle database schema
dist/            - Production build output
attached_assets/ - Generated images and assets
```

## Key Commands
- `npm run dev` - Start development server (port 5000)
- `npm run build` - Build for production
- `npm run start` - Run production build
- `npm run db:push` - Push database schema changes

## Environment Variables
- `DATABASE_URL` - PostgreSQL connection string (auto-configured)
- `COOKIE_SECRET` - Session cookie secret (required in production)
- `ENCRYPTION_KEY` - Encryption key for credential storage (recommended)
- `SUPERADMIN_USERNAME` / `SUPERADMIN_PASSWORD` - Admin credentials (defaults: admin/admin)

## Recent Changes
- 2026-02-15: Integrated lead training into Instagram auto-reply — instagramAutoReplyService.ts now reads leadTrainingConfig from widget_settings (fresh per request, not cached), builds lead collection prompts injected as final system message matching website chatbot pattern (mandatory field-by-field collection with phone digit validation); auto-extracts name/phone/email from conversation history using regex + name detection pipeline; auto-saves/updates leads to instagram_leads table (source='dm_conversation') with duplicate checking and data merging; all leads appear in Instagram Leads section
- 2026-02-15: Updated Instagram Conversations layout to match WhatsApp — gradient header card for list view (purple-to-pink), rich chat thread with gradient header/back button/avatar/refresh/date chip, date separators between days, proper chat bubbles (purple-pink gradient for AI, white for user), footer with view-only note
- 2026-02-15: Added page headings — WhatsApp AI Flows and WhatsApp Conversations headers with green icon badges; Instagram Flows wrapped in Card layout matching WhatsApp pattern
- 2026-02-15: Added Instagram Insights page — /api/instagram/insights endpoint queries instagram_flow_sessions, instagram_leads, instagram_messages with period filtering (today/yesterday/7d/30d/90d/all); InstagramInsights.tsx mirrors WAInsights layout with pink/purple/indigo Instagram theming; shows Total Sessions, Leads Captured, Total Messages, Completion Rate cards; Session Status Breakdown, Message Activity, Daily Sessions chart, Daily Leads breakdown; sidebar nav "Insights" under Instagram
- 2026-02-15: Added Instagram Leads feature — instagram_leads + instagram_lead_fields tables; leadCaptureEnabled on instagram_settings; backend CRUD endpoints for leads/lead-fields/capture-settings; auto-creates leads from completed Instagram flow sessions (collectedData → extractedData); InstagramLeads.tsx page with leads table + lead capture settings panel (enable toggle, default fields, custom fields); sidebar nav "Leads" under Instagram; 24h flow cooldown prevents repeat flows
- 2026-02-15: Built Instagram AI Agent feature — full backend: instagramService.ts (settings CRUD, message storage, conversation queries, Instagram Graph API integration), instagramAutoReplyService.ts (reuses WhatsApp AI engine with RAG/FAQ/custom instructions), webhook endpoints (GET verification + POST incoming DMs with X-Hub-Signature-256 validation), settings/conversations API routes; full frontend: InstagramSettings.tsx (webhook URL, IG credentials, auto-reply toggle, test connection), InstagramConversations.tsx (conversation list + message history); sidebar nav + App.tsx routes; schema: instagram_settings + instagram_messages tables, instagramEnabled on businessAccounts; SuperAdmin toggle + badge
- 2026-02-15: Added Extra tab to GroupTrainingEditor — Response Length (concise/balanced/detailed), Chat Behavior (auto-open chat, AI activation sound, sound style), Inactivity Nudge (enable/delay/use AI/fallback message); stored in account_group_extra_settings table; save + publish to all member accounts' widget_settings
- 2026-02-15: Added Journey Training tab to GroupTrainingEditor — full CRUD for group-level journeys and steps with drag-and-drop reorder, publish to all member accounts; uses account_group_journeys and account_group_journey_steps tables; mirrors ConversationJourneys.tsx patterns for step types, trigger keywords, exit conditions, conditional steps
- 2026-02-15: Added automatic lead creation on journey form completion — extracts phone/email/name from journey responses by step questionType, checks for duplicates within 24h window, auto-creates leads with source='journey_form' when contact data is present
- 2026-02-15: Improved phone validation to use last-position system message injection — `phoneValidationOverride` parameter added to `streamToolAwareResponse` and `generateToolAwareResponse` in llamaService.ts; appended to `finalOverride` (last system message, highest GPT attention weight); chatService.ts passes validation context as system override instead of replacing user message, preserving full conversation context for natural AI responses; capture_lead pre-validation safety net still in place as backup
- 2026-02-15: Removed Summarize button from Conversations page header
- 2026-02-15: Fixed duplicate lead creation after WhatsApp Flow completion — added `skipLeadCreation` flag and `storeMessageOnly()` method
- 2026-02-15: Made WhatsApp Flow completion message configurable — added `completionMessage` field to `whatsappFlows` table; editable in both Create and Edit flow dialogs; defaults to "Thank you! Your information has been recorded."
- 2026-02-15: Added intelligent WhatsApp Flow response handling — `detectTextStepIntent()` AI method classifies user replies as answer/question/invalid for text/input steps; `staticValidateInput()` provides fast regex validation for number/percentage/email/phone/url/date types; flow no longer blindly accepts off-topic questions as valid answers
- 2026-02-15: Added journey dropdown to GroupTrainingEditor menu item dialogs — new API endpoint fetches active journeys from all group member accounts; Add/Edit dialogs show grouped Select dropdown (by account name) instead of plain text "Journey ID" input when itemType is "form"
- 2026-02-15: Initial Replit environment setup, database provisioned, pgvector extension enabled
