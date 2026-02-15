import { useState, useEffect } from "react";
import { useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarHeader,
  SidebarFooter,
} from "@/components/ui/sidebar";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { Package, HelpCircle, ShieldCheck, LogOut, Contact, Home, Building2, Sparkles, Settings, Brain, BarChart3, MessageSquare, ShoppingBag, Calendar, GraduationCap, ChevronRight, Presentation, FileText, Key, LifeBuoy, ClipboardList, Route, Link2, Users, DollarSign, Percent, HardDrive, Gem, Image, Database, Camera, Cloud, Globe, Lightbulb, MessageCircle, MoreHorizontal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { AccountSwitcher } from "@/components/AccountSwitcher";
import type { MeResponseDto } from "@shared/dto";

interface AppSidebarProps {
  user: MeResponseDto | null;
}

export function AppSidebar({ user }: AppSidebarProps) {
  const [location, setLocation] = useLocation();
  const [isTrainingOpen, setIsTrainingOpen] = useState(false);
  const [isWhatsappOpen, setIsWhatsappOpen] = useState(
    location.startsWith("/admin/whatsapp") || location === "/admin/wa-insights"
  );
  const [isInstagramOpen, setIsInstagramOpen] = useState(
    location.startsWith("/admin/instagram")
  );

  useEffect(() => {
    if (location.startsWith("/admin/whatsapp") || location === "/admin/wa-insights") {
      setIsWhatsappOpen(true);
    }
    if (location.startsWith("/admin/instagram")) {
      setIsInstagramOpen(true);
    }
  }, [location]);

  const isSuperAdmin = user?.role === "super_admin";
  const isSuperAdminImpersonating = isSuperAdmin && !!user?.activeBusinessAccountId;
  const isGroupAdmin = user?.role === "account_group_admin";
  const showBusinessNav = (!isSuperAdmin && !isGroupAdmin) || isSuperAdminImpersonating;
  
  // Product tier determines overall feature access
  const productTier = user?.businessAccount?.productTier || 'chroney';
  // Use chroneyEnabled flag for Chat access (not productTier)
  const hasChroneyAccess = user?.businessAccount?.chroneyEnabled === true;
  const hasJewelryAccess = productTier === 'jewelry_showcase' || productTier === 'jewelry_showcase_chroney';
  
  // Feature flags from business account settings (still respect individual toggles within tiers)
  const hasShopifyEnabled = user?.businessAccount?.shopifyEnabled === true;
  const hasAppointmentsEnabled = user?.businessAccount?.appointmentsEnabled === true && hasChroneyAccess;
  const hasSupportTicketsEnabled = user?.businessAccount?.supportTicketsEnabled === true;
  // For jewelry-only tier, always show Jewelry Showcase (it's their only product)
  // For combo tier, respect the toggle setting
  const hasJewelryShowcaseEnabled = hasJewelryAccess && (
    productTier === 'jewelry_showcase' || 
    user?.businessAccount?.jewelryShowcaseEnabled === true
  );
  const hasWhatsappEnabled = user?.businessAccount?.whatsappEnabled === true;
  const hasInstagramEnabled = user?.businessAccount?.instagramEnabled === true;
  
  // Training and Products are available for both Chat and WhatsApp (AI needs training data)
  const hasTrainingAccess = hasChroneyAccess || hasWhatsappEnabled || hasInstagramEnabled;
  const hasProductsAccess = hasChroneyAccess || hasWhatsappEnabled || hasJewelryAccess;
  
  // System Mode: 'full' shows all features, 'essential' hides non-core pages
  // SuperAdmin impersonating always sees full features (bypass restriction)
  const systemMode = user?.businessAccount?.systemMode || 'full';
  const showFullFeatures = isSuperAdminImpersonating || systemMode === 'full';

  // Fetch open ticket count for badge
  const { data: ticketStats } = useQuery<{ open: number }>({
    queryKey: ["/api/tickets/stats"],
    enabled: showBusinessNav && !!user,
  });
  
  const openTicketCount = ticketStats?.open || 0;

  const handleLogout = async () => {
    try {
      await apiRequest("POST", "/api/auth/logout");
      // Clear all query cache to prevent cross-tenant data leakage
      queryClient.clear();
      window.location.href = "/";
    } catch (error) {
      console.error("Logout failed:", error);
    }
  };

  return (
    <Sidebar>
      <SidebarHeader className="p-4 border-b">
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 bg-gradient-to-br from-pink-500 via-purple-600 to-blue-600 rounded-full flex items-center justify-center flex-shrink-0">
            <Sparkles className="w-5 h-5 text-white" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="font-semibold text-sm">AI Chroney</h2>
            {showBusinessNav && user?.businessAccountId && user?.businessAccount?.name ? (
              <AccountSwitcher 
                businessName={user.businessAccount.name}
                businessAccountId={user.businessAccountId}
              />
            ) : (
              <p className="text-xs text-muted-foreground">{user?.username}</p>
            )}
          </div>
        </div>
      </SidebarHeader>

      <SidebarContent>
        {showBusinessNav && (
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                {hasChroneyAccess && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      onClick={() => setLocation("/")}
                      isActive={location === "/"}
                      data-testid="link-home"
                    >
                      <Home className="w-4 h-4" />
                      <span>Home</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                {hasChroneyAccess && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      onClick={() => setLocation("/insights")}
                      isActive={location === "/insights"}
                      data-testid="link-insights"
                    >
                      <BarChart3 className="w-4 h-4" />
                      <span>Insights</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                {hasJewelryShowcaseEnabled && (
                  <>
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/jewelry-showcase")}
                        isActive={location === "/jewelry-showcase"}
                        data-testid="link-jewelry-showcase"
                      >
                        <Gem className="w-4 h-4" />
                        <span>Vista Search</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/admin/jewelry-image-generator")}
                        isActive={location === "/admin/jewelry-image-generator"}
                        data-testid="link-vista-studio"
                      >
                        <Camera className="w-4 h-4" />
                        <span>Vista Studio</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  </>
                )}
                {hasChroneyAccess && (
                  <>
                    {/* Conversations - Always show (essential) */}
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/conversations")}
                        isActive={location === "/conversations"}
                        data-testid="link-conversations"
                      >
                        <MessageSquare className="w-4 h-4" />
                        <span>Conversations</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                    {/* Leads - Always show (essential) */}
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/admin/leads")}
                        isActive={location === "/admin/leads"}
                        data-testid="link-leads"
                      >
                        <Contact className="w-4 h-4" />
                        <span>Leads</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                    {/* Support Tickets - Only show in full mode AND when enabled */}
                    {showFullFeatures && hasSupportTicketsEnabled && (
                      <SidebarMenuItem>
                        <SidebarMenuButton
                          onClick={() => setLocation("/tickets")}
                          isActive={location === "/tickets" || location.startsWith("/tickets/")}
                          data-testid="link-support-tickets"
                        >
                          <LifeBuoy className="w-4 h-4" />
                          <span>Support Tickets</span>
                          {openTicketCount > 0 && (
                            <Badge variant="destructive" className="ml-auto text-xs" data-testid="badge-ticket-count">
                              {openTicketCount}
                            </Badge>
                          )}
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    )}
                  </>
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}

        {isSuperAdmin && !isSuperAdminImpersonating ? (
          <SidebarGroup>
            <SidebarGroupLabel>Super Admin</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/super-admin")}
                    isActive={location === "/super-admin"}
                    data-testid="link-super-admin"
                  >
                    <ShieldCheck className="w-4 h-4" />
                    <span>Business Accounts</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/super-admin/insights")}
                    isActive={location === "/super-admin/insights"}
                    data-testid="link-super-admin-insights"
                  >
                    <BarChart3 className="w-4 h-4" />
                    <span>Insights</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/super-admin/costs")}
                    isActive={location === "/super-admin/costs"}
                    data-testid="link-super-admin-costs"
                  >
                    <DollarSign className="w-4 h-4" />
                    <span>Cost Analytics</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/super-admin/demo")}
                    isActive={location === "/super-admin/demo"}
                    data-testid="link-super-admin-demo"
                  >
                    <Presentation className="w-4 h-4" />
                    <span>Demo</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/super-admin/api-keys")}
                    isActive={location === "/super-admin/api-keys"}
                    data-testid="link-super-admin-api-keys"
                  >
                    <Key className="w-4 h-4" />
                    <span>API Keys</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/super-admin/account-groups")}
                    isActive={location === "/super-admin/account-groups"}
                    data-testid="link-super-admin-account-groups"
                  >
                    <Link2 className="w-4 h-4" />
                    <span>Account Groups</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/super-admin/google-photos")}
                    isActive={location === "/super-admin/google-photos"}
                    data-testid="link-super-admin-google-photos"
                  >
                    <Cloud className="w-4 h-4" />
                    <span>Google Photos</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ) : isGroupAdmin ? (
          <SidebarGroup>
            <SidebarGroupLabel>Group Admin</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/group-admin/leads")}
                    isActive={location === "/group-admin/leads"}
                    data-testid="link-group-admin-leads"
                  >
                    <Users className="w-4 h-4" />
                    <span>Leads</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/group-admin/conversations")}
                    isActive={location === "/group-admin/conversations"}
                    data-testid="link-group-admin-conversations"
                  >
                    <MessageSquare className="w-4 h-4" />
                    <span>Conversations</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/group-admin/analytics")}
                    isActive={location === "/group-admin/analytics"}
                    data-testid="link-group-admin-analytics"
                  >
                    <BarChart3 className="w-4 h-4" />
                    <span>Analytics</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    onClick={() => setLocation("/group-admin/insights")}
                    isActive={location === "/group-admin/insights"}
                    data-testid="link-group-admin-insights"
                  >
                    <Lightbulb className="w-4 h-4" />
                    <span>Group Insights</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ) : (hasChroneyAccess || hasJewelryAccess || hasWhatsappEnabled || hasInstagramEnabled) ? (
            <SidebarGroup>
              <SidebarGroupLabel>Admin</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {/* WhatsApp Collapsible Section */}
                  {hasWhatsappEnabled && (
                    <Collapsible
                      open={isWhatsappOpen}
                      onOpenChange={setIsWhatsappOpen}
                      className="group/wa-collapsible"
                    >
                      <SidebarMenuItem>
                        <CollapsibleTrigger asChild>
                          <SidebarMenuButton>
                            <MessageSquare className="w-4 h-4" />
                            <span>WhatsApp</span>
                            <ChevronRight className="ml-auto w-4 h-4 transition-transform duration-200 group-data-[state=open]/wa-collapsible:rotate-90" />
                          </SidebarMenuButton>
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                          <SidebarMenuSub>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/whatsapp-leads")}
                                isActive={location === "/admin/whatsapp-leads"}
                                data-testid="link-whatsapp-leads"
                              >
                                <Users className="w-4 h-4" />
                                <span>Leads</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/whatsapp-conversations")}
                                isActive={location === "/admin/whatsapp-conversations"}
                                data-testid="link-whatsapp-conversations"
                              >
                                <MessageCircle className="w-4 h-4" />
                                <span>Conversations</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/whatsapp-flows")}
                                isActive={location === "/admin/whatsapp-flows"}
                                data-testid="link-whatsapp-flows"
                              >
                                <Route className="w-4 h-4" />
                                <span>AI Flows</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/wa-insights")}
                                isActive={location === "/admin/wa-insights"}
                                data-testid="link-wa-insights"
                              >
                                <BarChart3 className="w-4 h-4" />
                                <span>Insights</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                          </SidebarMenuSub>
                        </CollapsibleContent>
                      </SidebarMenuItem>
                    </Collapsible>
                  )}

                  {/* Instagram Collapsible Section */}
                  {hasInstagramEnabled && (
                    <Collapsible
                      open={isInstagramOpen}
                      onOpenChange={setIsInstagramOpen}
                      className="group/ig-collapsible"
                    >
                      <SidebarMenuItem>
                        <CollapsibleTrigger asChild>
                          <SidebarMenuButton>
                            <Camera className="w-4 h-4" />
                            <span>Instagram</span>
                            <ChevronRight className="ml-auto w-4 h-4 transition-transform duration-200 group-data-[state=open]/ig-collapsible:rotate-90" />
                          </SidebarMenuButton>
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                          <SidebarMenuSub>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/instagram-leads")}
                                isActive={location.includes("/admin/instagram-lead")}
                                data-testid="link-instagram-leads"
                              >
                                <Users className="w-4 h-4" />
                                <span>Leads</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/instagram-conversations")}
                                isActive={location === "/admin/instagram-conversations"}
                                data-testid="link-instagram-conversations"
                              >
                                <MessageCircle className="w-4 h-4" />
                                <span>Conversations</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/instagram-flows")}
                                isActive={location === "/admin/instagram-flows"}
                                data-testid="link-instagram-flows"
                              >
                                <Route className="w-4 h-4" />
                                <span>AI Flows</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/instagram-insights")}
                                isActive={location === "/admin/instagram-insights"}
                                data-testid="link-instagram-insights"
                              >
                                <BarChart3 className="w-4 h-4" />
                                <span>Insights</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                          </SidebarMenuSub>
                        </CollapsibleContent>
                      </SidebarMenuItem>
                    </Collapsible>
                  )}

                  {/* Training Collapsible Section - For Chroney or WhatsApp access (AI needs training data) */}
                  {hasTrainingAccess && showFullFeatures && (
                    <Collapsible
                      open={isTrainingOpen}
                      onOpenChange={setIsTrainingOpen}
                      className="group/collapsible"
                    >
                      <SidebarMenuItem>
                        <CollapsibleTrigger asChild>
                          <SidebarMenuButton>
                            <GraduationCap className="w-4 h-4" />
                            <span>Training</span>
                            <ChevronRight className="ml-auto w-4 h-4 transition-transform duration-200 group-data-[state=open]/collapsible:rotate-90" />
                          </SidebarMenuButton>
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                          <SidebarMenuSub>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/train-chroney")}
                                isActive={location === "/train-chroney"}
                                data-testid="link-train-chroney"
                              >
                                <Brain className="w-4 h-4" />
                                <span>Train Chroney</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/conversation-journeys")}
                                isActive={location === "/conversation-journeys"}
                                data-testid="link-conversation-journeys"
                              >
                                <Route className="w-4 h-4" />
                                <span>Journeys</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/faqs")}
                                isActive={location === "/admin/faqs"}
                                data-testid="link-faqs"
                              >
                                <HelpCircle className="w-4 h-4" />
                                <span>FAQs</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/about")}
                                isActive={location === "/admin/about"}
                                data-testid="link-about"
                              >
                                <Building2 className="w-4 h-4" />
                                <span>Website Scan</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/scan-docs")}
                                isActive={location === "/admin/scan-docs"}
                                data-testid="link-scan-docs"
                              >
                                <FileText className="w-4 h-4" />
                                <span>Scan Docs</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                onClick={() => setLocation("/admin/url-training")}
                                isActive={location === "/admin/url-training"}
                                data-testid="link-url-training"
                              >
                                <Globe className="w-4 h-4" />
                                <span>Scan URLs</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                          </SidebarMenuSub>
                        </CollapsibleContent>
                      </SidebarMenuItem>
                    </Collapsible>
                  )}

                  {/* Products - Available for Chroney, WhatsApp, or Jewelry access */}
                  {/* Show Products only when Shopify is NOT enabled */}
                  {hasProductsAccess && !hasShopifyEnabled && (
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/admin/products")}
                        isActive={location === "/admin/products"}
                        data-testid="link-products"
                      >
                        <Package className="w-4 h-4" />
                        <span>Products</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )}
                  {/* Show Shopify only when Shopify IS enabled and has product access */}
                  {hasProductsAccess && hasShopifyEnabled && (
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/admin/shopify")}
                        isActive={location === "/admin/shopify"}
                        data-testid="link-shopify"
                      >
                        <ShoppingBag className="w-4 h-4" />
                        <span>Shopify</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )}
                  {/* Show Match History for Jewelry Showcase users */}
                  {hasJewelryShowcaseEnabled && (
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/admin/uploads")}
                        isActive={location === "/admin/uploads"}
                        data-testid="link-uploads"
                      >
                        <Image className="w-4 h-4" />
                        <span>Match History</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )}
                  {/* Analytics - For Jewelry Showcase users */}
                  {hasJewelryShowcaseEnabled && (
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/vista-insights")}
                        isActive={location === "/vista-insights"}
                        data-testid="link-analytics"
                      >
                        <BarChart3 className="w-4 h-4" />
                        <span>Analytics</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )}
                  {/* Show Calendar only when Appointments IS enabled */}
                  {hasAppointmentsEnabled && (
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/admin/calendar")}
                        isActive={location === "/admin/calendar"}
                        data-testid="link-calendar"
                      >
                        <Calendar className="w-4 h-4" />
                        <span>Calendar</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )}
                  {hasChroneyAccess && (
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/admin/widget-settings")}
                        isActive={location === "/admin/widget-settings"}
                        data-testid="link-widget-settings"
                      >
                        <Settings className="w-4 h-4" />
                        <span>Widget</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )}
                  {hasChroneyAccess && (
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        onClick={() => setLocation("/admin/more")}
                        isActive={location === "/admin/more" || location.startsWith("/admin/menu-builder") || location === "/ai-insights" || location === "/question-bank" || location === "/admin/smart-discounts" || location.startsWith("/guidance-campaigns")}
                        data-testid="link-more"
                      >
                        <MoreHorizontal className="w-4 h-4" />
                        <span>More</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
        ) : null}
      </SidebarContent>

      <SidebarFooter className="p-4 border-t">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              onClick={() => setLocation(isSuperAdmin && !isSuperAdminImpersonating ? "/super-admin/settings" : "/admin/settings")}
              isActive={location === "/admin/settings" || location === "/super-admin/settings"}
              data-testid="link-settings"
            >
              <Settings className="w-4 h-4" />
              <span>Settings</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              onClick={handleLogout}
              data-testid="button-logout"
            >
              <LogOut className="w-4 h-4" />
              <span>Logout</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
