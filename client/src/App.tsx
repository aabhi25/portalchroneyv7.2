import { useState, useEffect } from "react";
import { Switch, Route, useLocation, Redirect } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider, SidebarTrigger, SidebarInset } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/AppSidebar";
import AdminProducts from "@/pages/AdminProducts";
import AdminFaqs from "@/pages/AdminFaqs";
import AdminLeads from "@/pages/AdminLeads";
import QuestionBank from "@/pages/QuestionBank";
import SupportTickets from "@/pages/support-tickets";
import TicketDetail from "@/pages/ticket-detail";
import AutomationAnalytics from "@/pages/automation-analytics";
import About from "@/pages/About";
import WidgetSettings from "@/pages/WidgetSettings";
import Settings from "@/pages/Settings";
import TrainChroney from "@/pages/TrainChroney";
import Insights from "@/pages/Insights";
import AIInsights from "@/pages/AIInsights";
import Conversations from "@/pages/Conversations";
import Calendar from "@/pages/Calendar";
import SuperAdmin from "@/pages/SuperAdmin";
import SuperAdminSettings from "@/pages/SuperAdminSettings";
import SuperAdminInsights from "@/pages/SuperAdminInsights";
import SuperAdminCosts from "@/pages/SuperAdminCosts";
import SuperAdminDemo from "@/pages/SuperAdminDemo";
import SuperAdminApiKeys from "@/pages/SuperAdminApiKeys";
import SuperAdminAccountGroups from "@/pages/SuperAdminAccountGroups";
import GroupInsightsPage from "@/pages/GroupInsightsPage";
import GroupTrainingEditor from "@/pages/GroupTrainingEditor";
import SuperAdminR2Settings from "@/pages/SuperAdminR2Settings";
import PublicDemo from "@/pages/PublicDemo";
import PublicChat from "@/pages/PublicChat";
import Login from "@/pages/Login";
import ChangePassword from "@/pages/ChangePassword";
import ResetPassword from "@/pages/ResetPassword";
import Home from "@/pages/Home";
import EmbedChat from "@/pages/EmbedChat";
import GuidanceChat from "@/pages/GuidanceChat";
import VoiceEmbed from "@/pages/VoiceEmbed";
import VoiceOrbEmbed from "@/pages/VoiceOrbEmbed";
import ImportExcel from "@/pages/ImportExcel";
import Shopify from "@/pages/Shopify";
import ErpSettings from "@/pages/ErpSettings";
import LeadSquaredSettings from "@/pages/LeadSquaredSettings";
import ScanDocs from "@/pages/ScanDocs";
import UrlTraining from "@/pages/UrlTraining";
import ConversationJourneys from "@/pages/ConversationJourneys";
import GuidanceCampaigns from "@/pages/GuidanceCampaigns";
import EditGuidanceCampaign from "@/pages/EditGuidanceCampaign";
import GuidanceCampaignSettings from "@/pages/GuidanceCampaignSettings";
import EditProactiveGuidanceRule from "@/pages/EditProactiveGuidanceRule";
import SmartDiscountsHub from "@/pages/SmartDiscountsHub";
import UrgencyOffersSettings from "@/pages/UrgencyOffersSettings";
import ExitIntentSettings from "@/pages/ExitIntentSettings";
import IdleTimeoutSettings from "@/pages/IdleTimeoutSettings";
import JewelryShowcase from "@/pages/JewelryShowcase";
import VistaInsights from "@/pages/VistaInsights";
import VisualSearchSettings from "@/pages/VisualSearchSettings";
import Uploads from "@/pages/Uploads";
import SuperAdminGooglePhotos from "@/pages/SuperAdminGooglePhotos";
import JewelryImageGenerator from "@/pages/JewelryImageGenerator";
import GroupAdminDashboard from "@/pages/GroupAdminDashboard";
import GroupAdminInsights from "@/pages/GroupAdminInsights";
import RazorpayRizeDemo from "@/pages/RazorpayRizeDemo";
import WhatsApp from "@/pages/WhatsApp";
import WAInsights from "@/pages/WAInsights";
import InstagramSettings from "@/pages/InstagramSettings";
import InstagramConversations from "@/pages/InstagramConversations";
import InstagramFlows from "@/pages/InstagramFlows";
import InstagramLeads from "@/pages/InstagramLeads";
import InstagramInsights from "@/pages/InstagramInsights";
import MoreFeatures from "@/pages/MoreFeatures";
import MenuBuilder from "@/pages/MenuBuilder";
import NotFound from "@/pages/not-found";
import { ImpersonationBanner } from "@/components/ImpersonationBanner";
import type { MeResponseDto } from "@shared/dto";

function AppContent({ currentUser }: { currentUser: MeResponseDto | null }) {
  const [location, setLocation] = useLocation();
  const [user, setUser] = useState<MeResponseDto | null>(currentUser);

  useEffect(() => {
    if (currentUser) {
      setUser(currentUser);
      // Check if password change is required or password is expired
      const isPasswordExpired = currentUser.tempPasswordExpiry && new Date(currentUser.tempPasswordExpiry) < new Date();
      if (currentUser.mustChangePassword === "true" || isPasswordExpired) {
        setLocation("/change-password");
      }
    }
  }, [currentUser, setLocation]);

  const handleLogin = (loggedInUser: MeResponseDto) => {
    setUser(loggedInUser);
  };

  // Public routes (no authentication required)
  if (location.startsWith("/reset-password")) {
    return <ResetPassword />;
  }

  if (location.startsWith("/embed/guidance")) {
    return <GuidanceChat />;
  }

  if (location.startsWith("/embed/voice-orb")) {
    return <VoiceOrbEmbed />;
  }

  if (location.startsWith("/embed/voice")) {
    return <VoiceEmbed />;
  }

  if (location.startsWith("/embed/chat")) {
    return <EmbedChat />;
  }

  if (location.startsWith("/demo/razorpay-rize")) {
    return <RazorpayRizeDemo />;
  }

  if (location.startsWith("/demo/")) {
    return <PublicDemo />;
  }

  if (location.startsWith("/public-chat/")) {
    return <PublicChat />;
  }

  // Show login page if not authenticated
  if (!user) {
    return <Login onLogin={handleLogin} />;
  }

  // Show change password page if required
  if (location === "/change-password") {
    return <ChangePassword />;
  }

  // Check if SuperAdmin is impersonating a business account
  const isSuperAdminImpersonating = user?.role === "super_admin" && user?.activeBusinessAccountId;

  // Authenticated routes
  return (
    <>
      <AppSidebar user={user} />
      <SidebarInset>
        {/* Show impersonation banner for SuperAdmins */}
        {user?.role === "super_admin" && <ImpersonationBanner />}
        <header className="flex h-14 shrink-0 items-center gap-2 border-b bg-background px-4 lg:hidden sticky top-0 z-10">
          <SidebarTrigger className="-ml-1" />
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold">AI Chroney</h1>
          </div>
        </header>
        <div className="flex-1 overflow-auto">
          <Switch>
            {user?.role === "super_admin" && !isSuperAdminImpersonating ? (
              <>
                <Route path="/">
                  <Redirect to="/super-admin" />
                </Route>
                <Route path="/super-admin" component={SuperAdmin} />
                <Route path="/admin/insights" component={SuperAdminInsights} />
                <Route path="/super-admin/insights" component={SuperAdminInsights} />
                <Route path="/super-admin/costs" component={SuperAdminCosts} />
                <Route path="/super-admin/demo" component={SuperAdminDemo} />
                <Route path="/super-admin/api-keys" component={SuperAdminApiKeys} />
                <Route path="/super-admin/google-photos" component={SuperAdminGooglePhotos} />
                <Route path="/super-admin/account-groups" component={SuperAdminAccountGroups} />
                <Route path="/super-admin/account-groups/:groupId/insights" component={GroupInsightsPage} />
                <Route path="/super-admin/account-groups/:groupId/training" component={GroupTrainingEditor} />
                <Route path="/super-admin/settings" component={SuperAdminSettings} />
                <Route path="/super-admin/r2-storage" component={SuperAdminR2Settings} />
              </>
            ) : user?.role === "account_group_admin" ? (
              <>
                <Route path="/">
                  <Redirect to="/group-admin/leads" />
                </Route>
                <Route path="/group-admin">
                  <Redirect to="/group-admin/leads" />
                </Route>
                <Route path="/group-admin/leads" component={GroupAdminDashboard} />
                <Route path="/group-admin/conversations" component={GroupAdminDashboard} />
                <Route path="/group-admin/analytics" component={GroupAdminDashboard} />
                <Route path="/group-admin/insights" component={GroupAdminInsights} />
              </>
            ) : (
              <>
                <Route path="/">
                  {user?.businessAccount?.productTier === 'jewelry_showcase' ? (
                    <Redirect to="/jewelry-showcase" />
                  ) : user?.businessAccount?.whatsappEnabled === true && user?.businessAccount?.chroneyEnabled !== true ? (
                    <Redirect to="/admin/whatsapp-leads" />
                  ) : user?.businessAccount?.instagramEnabled === true && user?.businessAccount?.chroneyEnabled !== true && user?.businessAccount?.whatsappEnabled !== true ? (
                    <Redirect to="/admin/instagram-settings" />
                  ) : (
                    <Home />
                  )}
                </Route>
                <Route path="/insights" component={Insights} />
                <Route path="/ai-insights" component={AIInsights} />
                <Route path="/conversations" component={Conversations} />
                <Route path="/train-chroney" component={TrainChroney} />
                <Route path="/admin/products" component={AdminProducts} />
                <Route path="/products/import-excel" component={ImportExcel} />
                <Route path="/admin/shopify" component={Shopify} />
                <Route path="/admin/erp" component={ErpSettings} />
                <Route path="/admin/visual-search-settings" component={VisualSearchSettings} />
                <Route path="/admin/smart-discounts" component={SmartDiscountsHub} />
                <Route path="/admin/smart-discounts/urgency-offers" component={UrgencyOffersSettings} />
                <Route path="/admin/smart-discounts/exit-intent" component={ExitIntentSettings} />
                <Route path="/admin/smart-discounts/idle-timeout" component={IdleTimeoutSettings} />
                <Route path="/jewelry-showcase" component={JewelryShowcase} />
                <Route path="/vista-insights" component={VistaInsights} />
                <Route path="/admin/uploads" component={Uploads} />
                <Route path="/admin/jewelry-image-generator" component={JewelryImageGenerator} />
                <Route path="/admin/crm">
                  <Redirect to="/admin/settings" />
                </Route>
                <Route path="/admin/leadsquared" component={LeadSquaredSettings} />
                <Route path="/admin/faqs" component={AdminFaqs} />
                <Route path="/admin/leads" component={AdminLeads} />
                <Route path="/question-bank" component={QuestionBank} />
                <Route path="/conversation-journeys" component={ConversationJourneys} />
                <Route path="/guidance-campaigns/:id/settings" component={GuidanceCampaignSettings} />
                <Route path="/guidance-campaigns/:id" component={EditGuidanceCampaign} />
                <Route path="/guidance-campaigns" component={GuidanceCampaigns} />
                <Route path="/proactive-guidance/:id" component={EditProactiveGuidanceRule} />
                <Route path="/tickets/:id" component={TicketDetail} />
                <Route path="/tickets" component={SupportTickets} />
                <Route path="/automation-analytics" component={AutomationAnalytics} />
                <Route path="/admin/calendar" component={Calendar} />
                <Route path="/admin/whatsapp" component={WhatsApp} />
                <Route path="/admin/whatsapp-conversations" component={WhatsApp} />
                <Route path="/admin/whatsapp-leads" component={WhatsApp} />
                <Route path="/admin/whatsapp-lead-capture-settings" component={WhatsApp} />
                <Route path="/admin/whatsapp-flows" component={WhatsApp} />
                <Route path="/admin/wa-insights" component={WAInsights} />
                <Route path="/admin/instagram-settings" component={InstagramSettings} />
                <Route path="/admin/instagram-conversations" component={InstagramConversations} />
                <Route path="/admin/instagram-flows" component={InstagramFlows} />
                <Route path="/admin/instagram-leads" component={InstagramLeads} />
                <Route path="/admin/instagram-lead-capture-settings" component={InstagramLeads} />
                <Route path="/admin/instagram-insights" component={InstagramInsights} />
                <Route path="/admin/about" component={About} />
                <Route path="/admin/scan-docs" component={ScanDocs} />
                <Route path="/admin/url-training" component={UrlTraining} />
                <Route path="/admin/widget-settings" component={WidgetSettings} />
                <Route path="/admin/more" component={MoreFeatures} />
                <Route path="/admin/menu-builder" component={MenuBuilder} />
                <Route path="/admin/settings" component={Settings} />
              </>
            )}
            <Route component={NotFound} />
          </Switch>
        </div>
      </SidebarInset>
    </>
  );
}

function AppWithProviders() {
  const [location] = useLocation();
  const style = {
    "--sidebar-width": "13rem",
    "--sidebar-width-icon": "4rem",
  } as React.CSSProperties;

  // Skip auth check for public routes
  const isPublicRoute = location.startsWith("/embed/chat") || location.startsWith("/reset-password") || location.startsWith("/public-chat/") || location.startsWith("/demo/");

  // Check authentication status ONCE (skip for public routes)
  const { data: currentUser, isLoading: authLoading } = useQuery<MeResponseDto>({
    queryKey: ["/api/auth/me"],
    retry: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    enabled: !isPublicRoute,
  });

  // Render public routes immediately without auth check
  if (isPublicRoute) {
    if (location.startsWith("/embed/chat")) {
      return <EmbedChat />;
    }
    if (location.startsWith("/reset-password")) {
      return <ResetPassword />;
    }
    if (location.startsWith("/demo/razorpay-rize")) {
      return <RazorpayRizeDemo />;
    }
    if (location.startsWith("/demo/")) {
      return <PublicDemo />;
    }
    if (location.startsWith("/public-chat/")) {
      return <PublicChat />;
    }
  }

  // Show centered loading while checking auth
  if (authLoading) {
    return (
      <div className="flex items-center justify-center h-screen w-screen bg-background">
        <div className="text-center">
          <div className="w-12 h-12 border-4 border-purple-600 border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
          <p className="text-base text-gray-600">Loading...</p>
        </div>
      </div>
    );
  }

  return (
    <TooltipProvider>
      <SidebarProvider style={style} defaultOpen={true}>
        <AppContent currentUser={currentUser || null} />
        <Toaster />
      </SidebarProvider>
    </TooltipProvider>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AppWithProviders />
    </QueryClientProvider>
  );
}

export default App;
