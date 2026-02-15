import { useState, useMemo, useEffect, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { type Lead } from "@shared/schema";
import type { MeResponseDto } from "@shared/dto";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { Download, Contact, Mail, Phone, MessageSquare, Calendar, User, Eye, ChevronLeft, ChevronRight, Search, X, CheckCircle2, XCircle, RefreshCw, Loader2, Users, GitBranch, MoreVertical, MapPin, Trash2, Upload, Info, Copy } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar as CalendarComponent } from "@/components/ui/calendar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { format, subDays, startOfDay, endOfDay } from "date-fns";
import * as XLSX from "xlsx";
import { useLocation } from "wouter";

type DatePreset = 'all' | 'today' | 'yesterday' | 'last7' | 'last30' | 'custom';

interface JourneyLead {
  id: string;
  journeyName: string;
  conversationId: string;
  conversationTitle: string;
  completed: boolean;
  responses: Array<{
    question: string;
    answer: string;
    stepOrder: number;
  }>;
  createdAt: string;
}

function friendlySyncError(error: string | null | undefined): string {
  if (!error) return "Sync failed — unknown reason";
  const e = error.toLowerCase();
  if (e.includes('401') || e.includes('unauthorized') || e.includes('authentication'))
    return "CRM login credentials are invalid — please check your API keys in settings";
  if (e.includes('403') || e.includes('forbidden'))
    return "CRM rejected the request — your API keys may not have permission for this action";
  if (e.includes('404') || e.includes('not found'))
    return "CRM endpoint not found — check if your CRM host URL is correct in settings";
  if (e.includes('409') || e.includes('duplicate') || e.includes('already exists'))
    return "This lead already exists in your CRM";
  if (e.includes('422') || e.includes('validation') || e.includes('invalid'))
    return "CRM rejected the data — a required field may be missing or in wrong format";
  if (e.includes('429') || e.includes('rate limit') || e.includes('too many'))
    return "Too many requests to CRM — try syncing again in a few minutes";
  if (e.includes('500') || e.includes('internal server'))
    return "CRM server had an internal error — try syncing again later";
  if (e.includes('502') || e.includes('503') || e.includes('504') || e.includes('timeout') || e.includes('unavailable'))
    return "CRM server is temporarily unavailable — try syncing again later";
  if (e.includes('econnrefused') || e.includes('enotfound') || e.includes('network'))
    return "Could not connect to CRM — check your internet connection or CRM host URL";
  if (e.includes('accesskey') || e.includes('secretkey') || e.includes('access key'))
    return "CRM API keys are missing or invalid — update them in LeadSquared settings";
  if (e.includes('field') && (e.includes('not found') || e.includes('invalid')))
    return "CRM rejected a field — check your field mappings in LeadSquared settings";
  return error;
}

export default function AdminLeads() {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const [activeTab, setActiveTab] = useState("contact");
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 20;
  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [fromDate, setFromDate] = useState<Date | undefined>(undefined);
  const [toDate, setToDate] = useState<Date | undefined>(undefined);
  const [searchQuery, setSearchQuery] = useState('');
  const prevFiltersRef = useRef({ datePreset, fromDate, toDate, searchQuery });
  const [selectedJourneyLead, setSelectedJourneyLead] = useState<JourneyLead | null>(null);
  const [journeyDataDialogOpen, setJourneyDataDialogOpen] = useState(false);
  const [leadToDelete, setLeadToDelete] = useState<Lead | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [syncAllDialogOpen, setSyncAllDialogOpen] = useState(false);
  const [selectedLeadDetails, setSelectedLeadDetails] = useState<Lead | null>(null);
  const [detailsDialogOpen, setDetailsDialogOpen] = useState(false);

  // Get current user to check if SuperAdmin (only SuperAdmins can delete leads)
  const { data: currentUser } = useQuery<MeResponseDto>({
    queryKey: ["/api/auth/me"],
  });
  const isSuperAdminImpersonating = currentUser?.role === "super_admin" && !!currentUser?.activeBusinessAccountId;

  const queryParams = useMemo(() => {
    const params = new URLSearchParams();
    
    let from: Date | undefined;
    let to: Date | undefined;
    
    const today = startOfDay(new Date());
    
    switch (datePreset) {
      case 'all':
        break;
      case 'today':
        from = today;
        to = endOfDay(today);
        break;
      case 'yesterday':
        const yesterday = subDays(today, 1);
        from = yesterday;
        to = endOfDay(yesterday);
        break;
      case 'last7':
        from = subDays(today, 7);
        to = endOfDay(today);
        break;
      case 'last30':
        from = subDays(today, 30);
        to = endOfDay(today);
        break;
      case 'custom':
        from = fromDate ? startOfDay(fromDate) : undefined;
        to = toDate ? endOfDay(toDate) : undefined;
        break;
    }
    
    if (from) params.append('fromDate', from.toISOString());
    if (to) params.append('toDate', to.toISOString());
    const trimmedSearch = searchQuery.trim();
    if (trimmedSearch) params.append('search', trimmedSearch);
    params.append('page', currentPage.toString());
    params.append('limit', itemsPerPage.toString());
    
    return params.toString() ? `?${params.toString()}` : '';
  }, [datePreset, fromDate, toDate, searchQuery, currentPage]);

  const { data, isLoading } = useQuery<{ leads: Lead[]; total: number }>({
    queryKey: ["/api/leads", queryParams],
    queryFn: async () => {
      const response = await fetch(`/api/leads${queryParams}`, {
        credentials: "include",
      });
      if (!response.ok) {
        throw new Error("Failed to fetch leads");
      }
      return response.json();
    },
  });

  const leads = data?.leads || [];
  const totalPages = Math.ceil((data?.total || 0) / itemsPerPage);

  // Journey Leads Query
  const { data: journeyData, isLoading: isLoadingJourneyLeads } = useQuery<{ journeyLeads: JourneyLead[]; total: number }>({
    queryKey: ["/api/journey-leads", queryParams],
    queryFn: async () => {
      const response = await fetch(`/api/journey-leads${queryParams}`, {
        credentials: "include",
      });
      if (!response.ok) {
        throw new Error("Failed to fetch journey leads");
      }
      return response.json();
    },
    enabled: activeTab === "journey",
  });

  const journeyLeads = journeyData?.journeyLeads || [];
  const journeyTotalPages = Math.ceil((journeyData?.total || 0) / itemsPerPage);

  // Reset to page 1 only when filters actually change (not on background refetches)
  useEffect(() => {
    const prev = prevFiltersRef.current;
    const hasChanged = 
      prev.datePreset !== datePreset ||
      prev.fromDate !== fromDate ||
      prev.toDate !== toDate ||
      prev.searchQuery !== searchQuery;
    
    if (hasChanged) {
      setCurrentPage(1);
      prevFiltersRef.current = { datePreset, fromDate, toDate, searchQuery };
    }
  }, [datePreset, fromDate, toDate, searchQuery]);

  // Clamp currentPage to totalPages when results change, reset to page 1 if no results
  useEffect(() => {
    if (data === undefined) return;
    
    if (totalPages === 0 && currentPage !== 1) {
      setCurrentPage(1);
    } else if (totalPages > 0 && currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [data, totalPages, currentPage]);

  // Sync lead to LeadSquared mutation
  const syncLeadMutation = useMutation({
    mutationFn: async (leadId: string) => {
      return await apiRequest("POST", `/api/leadsquared/sync-lead/${leadId}`);
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/leads"], exact: false });
      toast({
        title: "Sync Successful",
        description: data.message || "Lead synced to LeadSquared successfully",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Sync Failed",
        description: error.message || "Failed to sync lead to LeadSquared",
        variant: "destructive",
      });
    },
  });

  const handleSyncLead = (leadId: string) => {
    syncLeadMutation.mutate(leadId);
  };

  const deleteLeadMutation = useMutation({
    mutationFn: async (leadId: string) => {
      return await apiRequest("DELETE", `/api/leads/${leadId}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/leads"], exact: false });
      toast({
        title: "Lead Deleted",
        description: "Lead has been deleted successfully",
      });
      setDeleteDialogOpen(false);
      setLeadToDelete(null);
    },
    onError: (error: any) => {
      toast({
        title: "Delete Failed",
        description: error.message || "Failed to delete lead",
        variant: "destructive",
      });
    },
  });

  const handleDeleteLead = (lead: Lead) => {
    setLeadToDelete(lead);
    setDeleteDialogOpen(true);
  };

  const confirmDeleteLead = () => {
    if (leadToDelete) {
      deleteLeadMutation.mutate(leadToDelete.id);
    }
  };

  // Check if LeadSquared integration is enabled
  const { data: leadsquaredSettings } = useQuery<{ enabled: boolean; hasCredentials: boolean }>({
    queryKey: ["/api/leadsquared/settings"],
    queryFn: async () => {
      const response = await fetch("/api/leadsquared/settings", {
        credentials: "include",
      });
      if (!response.ok) {
        return { enabled: false, hasCredentials: false };
      }
      return response.json();
    },
  });

  const isLeadsquaredConfigured = leadsquaredSettings?.enabled && leadsquaredSettings?.hasCredentials;

  // Sync all leads to LeadSquared mutation
  const syncAllMutation = useMutation({
    mutationFn: async () => {
      return await apiRequest("POST", "/api/leadsquared/sync-all");
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/leads"], exact: false });
      setSyncAllDialogOpen(false);
      toast({
        title: "Sync Complete",
        description: data.message || `Synced ${data.synced} leads to LeadSquared`,
      });
    },
    onError: (error: any) => {
      setSyncAllDialogOpen(false);
      toast({
        title: "Sync Failed",
        description: error.message || "Failed to sync leads to LeadSquared",
        variant: "destructive",
      });
    },
  });

  const handleSyncAll = () => {
    setSyncAllDialogOpen(true);
  };

  const confirmSyncAll = () => {
    syncAllMutation.mutate();
  };

  const handleViewConversation = (conversationId: string) => {
    setLocation(`/conversations?id=${conversationId}`);
  };

  const handleExport = async () => {
    try {
      // Build filter params (same as pagination query)
      const exportParams = new URLSearchParams();
      
      let from: Date | undefined;
      let to: Date | undefined;
      const today = startOfDay(new Date());
      
      switch (datePreset) {
        case 'today':
          from = today;
          to = endOfDay(today);
          break;
        case 'yesterday':
          const yesterday = subDays(today, 1);
          from = yesterday;
          to = endOfDay(yesterday);
          break;
        case 'last7':
          from = subDays(today, 7);
          to = endOfDay(today);
          break;
        case 'last30':
          from = subDays(today, 30);
          to = endOfDay(today);
          break;
        case 'custom':
          from = fromDate ? startOfDay(fromDate) : undefined;
          to = toDate ? endOfDay(toDate) : undefined;
          break;
      }
      
      if (from) exportParams.append('fromDate', from.toISOString());
      if (to) exportParams.append('toDate', to.toISOString());
      const trimmedSearch = searchQuery.trim();
      if (trimmedSearch) exportParams.append('search', trimmedSearch);
      
      const exportQueryString = exportParams.toString() ? `?${exportParams.toString()}` : '';
      
      // Fetch leads using dedicated export endpoint with filters
      const response = await fetch(`/api/leads/export${exportQueryString}`, {
        credentials: "include",
      });
      
      if (!response.ok) {
        throw new Error("Failed to fetch leads for export");
      }
      
      const exportData = await response.json();
      const allLeads = exportData.leads || [];
      
      if (allLeads.length === 0) {
        toast({
          title: "No leads to export",
          description: "There are no leads available to export.",
          variant: "destructive",
        });
        return;
      }

      // Prepare data for Excel export
      const worksheetData = allLeads.map((lead: Lead) => ({
        Name: lead.name,
        Email: lead.email,
        Phone: lead.phone || "",
        City: lead.city || "",
        Message: lead.message || "",
        "Created At": format(new Date(lead.createdAt), "yyyy-MM-dd HH:mm:ss")
      }));

      // Create workbook and worksheet
      const worksheet = XLSX.utils.json_to_sheet(worksheetData);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, "Leads");

      // Set column widths for better readability
      worksheet["!cols"] = [
        { wch: 20 }, // Name
        { wch: 30 }, // Email
        { wch: 15 }, // Phone
        { wch: 15 }, // City
        { wch: 40 }, // Message
        { wch: 20 }, // Created At
      ];

      // Generate Excel file and trigger download
      const filename = `leads-${format(new Date(), "yyyy-MM-dd")}.xlsx`;
      XLSX.writeFile(workbook, filename);

      toast({
        title: "Export successful",
        description: `Exported ${allLeads.length} leads to Excel file.`,
      });
    } catch (error: any) {
      toast({
        title: "Export failed",
        description: error.message || "Failed to export leads",
        variant: "destructive",
      });
    }
  };

  return (
    <div className="p-4 md:p-6 max-w-7xl mx-auto">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-2xl flex items-center gap-2">
                <Contact className="w-6 h-6 text-purple-600" />
                Leads Management
              </CardTitle>
              <CardDescription>View and export captured leads from conversations</CardDescription>
            </div>
            {activeTab === "contact" && (
              <div className="flex gap-2">
                {isLeadsquaredConfigured && (
                  <Button 
                    onClick={handleSyncAll} 
                    disabled={(data?.total || 0) === 0 || syncAllMutation.isPending} 
                    variant="outline"
                    className="border-green-500 text-green-600 hover:bg-green-50"
                  >
                    {syncAllMutation.isPending ? (
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    ) : (
                      <Upload className="h-4 w-4 mr-2" />
                    )}
                    Sync All to CRM
                  </Button>
                )}
                <Button onClick={handleExport} disabled={(data?.total || 0) === 0} data-testid="button-export-leads" className="bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700">
                  <Download className="h-4 w-4 mr-2" />
                  Export All ({data?.total || 0})
                </Button>
              </div>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
            <TabsList className="grid w-full max-w-[400px] grid-cols-2 bg-gradient-to-r from-purple-50 to-white backdrop-blur-sm shadow-md h-auto p-1 rounded-xl mb-6">
              <TabsTrigger value="contact" className="flex items-center gap-2 rounded-lg data-[state=active]:bg-gradient-to-r data-[state=active]:from-purple-200 data-[state=active]:to-blue-100 data-[state=active]:text-purple-900 data-[state=active]:font-semibold">
                <Contact className="h-4 w-4" />
                Contact Leads
              </TabsTrigger>
              <TabsTrigger value="journey" className="flex items-center gap-2 rounded-lg data-[state=active]:bg-gradient-to-r data-[state=active]:from-purple-200 data-[state=active]:to-blue-100 data-[state=active]:text-purple-900 data-[state=active]:font-semibold">
                <GitBranch className="h-4 w-4" />
                Journey Leads
              </TabsTrigger>
            </TabsList>

            <TabsContent value="contact" className="mt-0">
          {/* Search and Filter Controls */}
          <div className="mb-6 space-y-4">
            <div className="flex flex-col sm:flex-row gap-3">
              {/* Search Input */}
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
                <Input
                  type="text"
                  placeholder="Search leads by name, email, phone, or message..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-10 pr-10"
                />
                {searchQuery && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setSearchQuery('')}
                    className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 p-0 hover:bg-gray-100"
                  >
                    <X className="h-4 w-4 text-gray-400" />
                  </Button>
                )}
              </div>

              {/* Date Filter Buttons */}
              <div className="flex gap-2 flex-wrap">
                <Button
                  variant={datePreset === 'all' ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setDatePreset('all')}
                  className={datePreset === 'all' ? 'bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700' : ''}
                >
                  All Time
                </Button>
                <Button
                  variant={datePreset === 'today' ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setDatePreset('today')}
                  className={datePreset === 'today' ? 'bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700' : ''}
                >
                  Today
                </Button>
                <Button
                  variant={datePreset === 'last7' ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setDatePreset('last7')}
                  className={datePreset === 'last7' ? 'bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700' : ''}
                >
                  Last 7 Days
                </Button>
                <Button
                  variant={datePreset === 'last30' ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setDatePreset('last30')}
                  className={datePreset === 'last30' ? 'bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700' : ''}
                >
                  Last 30 Days
                </Button>

                {/* Custom Date Range */}
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant={datePreset === 'custom' ? 'default' : 'outline'}
                      size="sm"
                      className={datePreset === 'custom' ? 'bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700' : ''}
                    >
                      <Calendar className="h-4 w-4 mr-2" />
                      Custom Range
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="end">
                    <div className="p-4 space-y-4">
                      <div>
                        <label className="text-sm font-medium mb-2 block">From Date</label>
                        <CalendarComponent
                          mode="single"
                          selected={fromDate}
                          onSelect={(date) => {
                            setFromDate(date);
                            setDatePreset('custom');
                          }}
                          initialFocus
                        />
                      </div>
                      <div>
                        <label className="text-sm font-medium mb-2 block">To Date</label>
                        <CalendarComponent
                          mode="single"
                          selected={toDate}
                          onSelect={(date) => {
                            setToDate(date);
                            setDatePreset('custom');
                          }}
                        />
                      </div>
                      {(fromDate || toDate) && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setFromDate(undefined);
                            setToDate(undefined);
                            setDatePreset('all');
                          }}
                          className="w-full"
                        >
                          Clear Dates
                        </Button>
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
              </div>
            </div>

            {/* Active Filters Display */}
            {(searchQuery || datePreset !== 'all') && (
              <div className="flex items-center gap-2 text-sm text-gray-600">
                <span className="font-medium">Active filters:</span>
                {searchQuery && (
                  <Badge variant="secondary" className="gap-1">
                    <Search className="h-3 w-3" />
                    "{searchQuery}"
                  </Badge>
                )}
                {datePreset !== 'all' && (
                  <Badge variant="secondary" className="gap-1">
                    <Calendar className="h-3 w-3" />
                    {datePreset === 'today' && 'Today'}
                    {datePreset === 'yesterday' && 'Yesterday'}
                    {datePreset === 'last7' && 'Last 7 Days'}
                    {datePreset === 'last30' && 'Last 30 Days'}
                    {datePreset === 'custom' && (
                      <>
                        {fromDate ? format(fromDate, 'MMM d, yyyy') : '...'}
                        {' → '}
                        {toDate ? format(toDate, 'MMM d, yyyy') : '...'}
                      </>
                    )}
                  </Badge>
                )}
              </div>
            )}
          </div>

          {isLoading ? (
            <div className="flex items-center justify-center py-12">
              <div className="text-center">
                <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
                <p className="text-sm text-muted-foreground">Loading leads...</p>
              </div>
            </div>
          ) : leads.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <div className="w-20 h-20 rounded-full bg-gradient-to-br from-purple-100 to-blue-100 flex items-center justify-center mb-4">
                <Contact className="w-10 h-10 text-purple-600" />
              </div>
              <h3 className="text-lg font-semibold text-gray-900 mb-2">No leads yet</h3>
              <p className="text-sm text-muted-foreground max-w-md">
                Leads will appear here when users provide their contact information through the AI chat.
              </p>
            </div>
          ) : (
            <div className="rounded-xl border border-gray-200 overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow className="bg-gradient-to-r from-purple-50 to-blue-50 hover:from-purple-50 hover:to-blue-50">
                    <TableHead className="font-semibold text-gray-900 w-[180px] px-4 py-3">
                      <div className="flex items-center gap-2">
                        <User className="h-4 w-4 text-purple-600" />
                        Name
                      </div>
                    </TableHead>
                    <TableHead className="font-semibold text-gray-900 w-[220px] px-4 py-3">
                      <div className="flex items-center gap-2">
                        <Mail className="h-4 w-4 text-blue-600" />
                        Email
                      </div>
                    </TableHead>
                    <TableHead className="font-semibold text-gray-900 w-[140px] px-4 py-3">
                      <div className="flex items-center gap-2">
                        <Phone className="h-4 w-4 text-green-600" />
                        Phone
                      </div>
                    </TableHead>
                    <TableHead className="font-semibold text-gray-900 w-[100px] px-4 py-3">
                      <div className="flex items-center gap-2">
                        <MapPin className="h-4 w-4 text-red-500" />
                        City
                      </div>
                    </TableHead>
                    <TableHead className="font-semibold text-gray-900 w-[180px] px-4 py-3">
                      <div className="flex items-center gap-2">
                        <MessageSquare className="h-4 w-4 text-purple-600" />
                        Topics of Interest
                      </div>
                    </TableHead>
                    <TableHead className="font-semibold text-gray-900 w-[120px] px-4 py-3">
                      <div className="flex items-center gap-2">
                        <Calendar className="h-4 w-4 text-orange-600" />
                        Created
                      </div>
                    </TableHead>
                    <TableHead className="font-semibold text-gray-900 w-[60px] px-2 py-3">
                      <div className="flex items-center gap-1">
                        <Users className="h-4 w-4 text-blue-600" />
                      </div>
                    </TableHead>
                    <TableHead className="text-center font-semibold text-gray-900 w-[50px] px-2 py-3"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {leads.map((lead: Lead, index: number) => {
                    const getInitials = (name: string | null) => {
                      if (!name) return "?";
                      return name
                        .split(" ")
                        .map(n => n[0])
                        .join("")
                        .toUpperCase()
                        .slice(0, 2);
                    };

                    const getAvatarColor = (name: string | null) => {
                      if (!name) return "bg-gray-500";
                      const colors = [
                        "bg-gradient-to-br from-purple-500 to-purple-600",
                        "bg-gradient-to-br from-blue-500 to-blue-600",
                        "bg-gradient-to-br from-green-500 to-green-600",
                        "bg-gradient-to-br from-orange-500 to-orange-600",
                        "bg-gradient-to-br from-pink-500 to-pink-600",
                        "bg-gradient-to-br from-indigo-500 to-indigo-600",
                      ];
                      const index = name.charCodeAt(0) % colors.length;
                      return colors[index];
                    };

                    return (
                      <TableRow key={lead.id} className="group hover:bg-purple-50/50 transition-colors">
                        <TableCell className="font-medium px-4 py-3">
                          <div className="flex items-center gap-3">
                            <Avatar className={`h-9 w-9 flex-shrink-0 ${getAvatarColor(lead.name)}`}>
                              <AvatarFallback className="text-white font-semibold bg-transparent text-sm">
                                {getInitials(lead.name)}
                              </AvatarFallback>
                            </Avatar>
                            <span className="text-gray-900 font-medium truncate max-w-[120px]">{lead.name || "Anonymous"}</span>
                          </div>
                        </TableCell>
                        <TableCell className="px-4 py-3">
                          {lead.email ? (
                            <a 
                              href={`mailto:${lead.email}`}
                              className="text-sm text-blue-600 hover:text-blue-700 hover:underline transition-colors break-all"
                            >
                              {lead.email}
                            </a>
                          ) : (
                            <span className="text-gray-400 text-sm">—</span>
                          )}
                        </TableCell>
                        <TableCell className="px-4 py-3">
                          {lead.phone ? (
                            <a 
                              href={`tel:${lead.phone}`}
                              className="text-sm text-green-600 hover:text-green-700 hover:underline transition-colors font-mono"
                            >
                              {lead.phone}
                            </a>
                          ) : (
                            <span className="text-gray-400 text-sm">—</span>
                          )}
                        </TableCell>
                        <TableCell className="px-4 py-3">
                          {lead.city ? (
                            <span className="text-sm text-gray-600">{lead.city}</span>
                          ) : (
                            <span className="text-gray-400 text-sm">—</span>
                          )}
                        </TableCell>
                        <TableCell className="px-4 py-3">
                          {(lead.topicsOfInterest && Array.isArray(lead.topicsOfInterest) && lead.topicsOfInterest.length > 0) ? (
                            <div className="flex flex-wrap gap-1">
                              {(lead.topicsOfInterest as string[]).slice(0, 4).map((topic, i) => {
                                const colors = [
                                  'bg-purple-100 text-purple-700',
                                  'bg-blue-100 text-blue-700',
                                  'bg-green-100 text-green-700',
                                  'bg-orange-100 text-orange-700'
                                ];
                                return (
                                  <span 
                                    key={i} 
                                    className={`px-2 py-0.5 text-xs font-medium rounded-full ${colors[i % colors.length]}`}
                                  >
                                    {topic}
                                  </span>
                                );
                              })}
                            </div>
                          ) : lead.message ? (
                            <span className="text-sm text-gray-500 italic">
                              {lead.message}
                            </span>
                          ) : (
                            <span className="text-gray-400 text-sm">—</span>
                          )}
                        </TableCell>
                        <TableCell className="text-sm text-gray-600 whitespace-nowrap px-4 py-3">
                          <div className="flex flex-col">
                            <span>{format(new Date(lead.createdAt), "MMM d")}</span>
                            <span className="text-xs text-gray-400">{format(new Date(lead.createdAt), "h:mm a")}</span>
                          </div>
                        </TableCell>
                        <TableCell className="px-2 py-3">
                          {lead.leadsquaredSyncStatus === 'synced' ? (
                            <div className="flex items-center gap-1 text-green-600">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                            </div>
                          ) : lead.leadsquaredSyncStatus === 'failed' ? (
                            <div 
                              className="flex items-center gap-1 text-red-600 cursor-help" 
                              title={friendlySyncError(lead.leadsquaredSyncError)}
                            >
                              <XCircle className="h-3.5 w-3.5" />
                            </div>
                          ) : syncLeadMutation.isPending && syncLeadMutation.variables === lead.id ? (
                            <div className="flex items-center gap-1 text-blue-600">
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            </div>
                          ) : (
                            <span className="text-gray-400 text-xs">—</span>
                          )}
                        </TableCell>
                        <TableCell className="text-center px-2 py-3">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-8 w-8 text-gray-400 hover:text-gray-600"
                              >
                                <MoreVertical className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-40">
                              <DropdownMenuItem 
                                onClick={() => {
                                  setSelectedLeadDetails(lead);
                                  setDetailsDialogOpen(true);
                                }}
                                className="cursor-pointer"
                              >
                                <Info className="h-4 w-4 mr-2 text-blue-600" />
                                View Details
                              </DropdownMenuItem>
                              {lead.conversationId && (
                                <DropdownMenuItem 
                                  onClick={() => handleViewConversation(lead.conversationId!)}
                                  className="cursor-pointer"
                                >
                                  <Eye className="h-4 w-4 mr-2 text-purple-600" />
                                  View Chat
                                </DropdownMenuItem>
                              )}
                              {(lead.leadsquaredSyncStatus === 'failed' || !lead.leadsquaredSyncStatus) && (
                                <DropdownMenuItem 
                                  onClick={() => handleSyncLead(lead.id)}
                                  disabled={syncLeadMutation.isPending}
                                  className="cursor-pointer"
                                >
                                  <RefreshCw className={`h-4 w-4 mr-2 text-blue-600 ${syncLeadMutation.isPending && syncLeadMutation.variables === lead.id ? 'animate-spin' : ''}`} />
                                  {lead.leadsquaredSyncStatus === 'failed' ? 'Retry Sync' : 'Sync to CRM'}
                                </DropdownMenuItem>
                              )}
                              {isSuperAdminImpersonating && (
                                <DropdownMenuItem 
                                  onClick={() => handleDeleteLead(lead)}
                                  className="cursor-pointer text-red-600 focus:text-red-600"
                                >
                                  <Trash2 className="h-4 w-4 mr-2" />
                                  Delete Lead
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}

          {/* Pagination Controls */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between gap-2 mt-4 pt-4 border-t border-gray-200">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                disabled={currentPage === 1}
                className="flex items-center gap-1"
              >
                <ChevronLeft className="w-4 h-4" />
                Previous
              </Button>
              <span className="text-sm text-gray-600 font-medium">
                Page {currentPage} of {totalPages}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                disabled={currentPage === totalPages}
                className="flex items-center gap-1"
              >
                Next
                <ChevronRight className="w-4 h-4" />
              </Button>
            </div>
          )}
            </TabsContent>

            {/* Journey Leads Tab */}
            <TabsContent value="journey" className="mt-0">
              {/* Search and Filter Controls */}
              <div className="mb-6 space-y-4">
                <div className="flex flex-col sm:flex-row gap-3">
                  <div className="relative flex-1">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
                    <Input
                      type="text"
                      placeholder="Search journey leads by journey name..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="pl-10 pr-10"
                    />
                    {searchQuery && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setSearchQuery('')}
                        className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 p-0 hover:bg-gray-100"
                      >
                        <X className="h-4 w-4 text-gray-400" />
                      </Button>
                    )}
                  </div>
                </div>
              </div>

              {isLoadingJourneyLeads ? (
                <div className="flex items-center justify-center py-12">
                  <div className="text-center">
                    <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
                    <p className="text-sm text-muted-foreground">Loading journey leads...</p>
                  </div>
                </div>
              ) : journeyLeads.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-16 text-center">
                  <GitBranch className="w-16 h-16 text-gray-300 mb-4" />
                  <h3 className="text-lg font-semibold text-gray-900 mb-2">No Journey Leads Found</h3>
                  <p className="text-sm text-gray-600 max-w-md">
                    Journey responses will appear here once visitors complete conversation journeys.
                  </p>
                </div>
              ) : (
                <div className="rounded-md border overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-[200px]">Journey</TableHead>
                        <TableHead>Collected Data</TableHead>
                        <TableHead className="w-[150px]">Date</TableHead>
                        <TableHead className="w-[80px]">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {journeyLeads.map((journeyLead) => (
                        <TableRow key={journeyLead.id}>
                          <TableCell className="font-medium">
                            <div className="flex items-center gap-2">
                              <GitBranch className="w-4 h-4 text-purple-600" />
                              <span className="max-w-[180px] truncate">{journeyLead.journeyName}</span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div 
                              className={`space-y-1 ${journeyLead.responses.length > 3 ? 'cursor-pointer hover:bg-gray-50 rounded-md p-2 -m-2 transition-colors' : ''}`}
                              onClick={() => {
                                if (journeyLead.responses.length > 3) {
                                  setSelectedJourneyLead(journeyLead);
                                  setJourneyDataDialogOpen(true);
                                }
                              }}
                            >
                              {journeyLead.responses.slice(0, 3).map((resp, idx) => (
                                <div key={idx} className="text-sm">
                                  <span className="font-medium text-gray-700">{resp.question}:</span>{' '}
                                  <span className="text-gray-600">{resp.answer}</span>
                                </div>
                              ))}
                              {journeyLead.responses.length > 3 && (
                                <div className="text-xs text-purple-600 font-medium hover:text-purple-700">
                                  +{journeyLead.responses.length - 3} more responses (click to view all)
                                </div>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="text-sm text-gray-600">
                            {format(new Date(journeyLead.createdAt), "MMM d, yyyy")}
                            <div className="text-xs text-gray-400">
                              {format(new Date(journeyLead.createdAt), "h:mm a")}
                            </div>
                          </TableCell>
                          <TableCell>
                            <Button
                              size="icon"
                              variant="ghost"
                              onClick={() => handleViewConversation(journeyLead.conversationId)}
                              className="h-8 w-8 text-gray-400 hover:text-purple-600 hover:bg-purple-50 transition-all"
                              title="View conversation"
                            >
                              <Eye className="h-4 w-4" />
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}

              {/* Pagination Controls for Journey Leads */}
              {journeyTotalPages > 1 && (
                <div className="flex items-center justify-between gap-2 mt-4 pt-4 border-t border-gray-200">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                    disabled={currentPage === 1}
                    className="flex items-center gap-1"
                  >
                    <ChevronLeft className="w-4 h-4" />
                    Previous
                  </Button>
                  <span className="text-sm text-gray-600 font-medium">
                    Page {currentPage} of {journeyTotalPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setCurrentPage(prev => Math.min(journeyTotalPages, prev + 1))}
                    disabled={currentPage === journeyTotalPages}
                    className="flex items-center gap-1"
                  >
                    Next
                    <ChevronRight className="w-4 h-4" />
                  </Button>
                </div>
              )}
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      {/* Journey Data Dialog */}
      <AlertDialog open={journeyDataDialogOpen} onOpenChange={setJourneyDataDialogOpen}>
        <AlertDialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <GitBranch className="w-5 h-5 text-purple-600" />
              {selectedJourneyLead?.journeyName || 'Journey Responses'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              All collected data from this journey session
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-4 py-4">
            {selectedJourneyLead?.responses.map((resp, idx) => (
              <div key={idx} className="border-l-2 border-purple-200 pl-4 py-2">
                <div className="text-sm font-medium text-gray-700 mb-1">
                  {resp.question}
                </div>
                <div className="text-sm text-gray-900 bg-gray-50 px-3 py-2 rounded-md">
                  {resp.answer}
                </div>
              </div>
            ))}
          </div>
          <AlertDialogFooter>
            <AlertDialogAction onClick={() => setJourneyDataDialogOpen(false)}>
              Close
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Lead Confirmation Dialog */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Lead</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete this lead? This action cannot be undone.
              {leadToDelete && (
                <div className="mt-2 p-3 bg-gray-50 rounded-md">
                  <div className="text-sm">
                    <strong>Name:</strong> {leadToDelete.name || 'N/A'}
                  </div>
                  <div className="text-sm">
                    <strong>Email:</strong> {leadToDelete.email || 'N/A'}
                  </div>
                  <div className="text-sm">
                    <strong>Phone:</strong> {leadToDelete.phone || 'N/A'}
                  </div>
                </div>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteLeadMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction 
              onClick={confirmDeleteLead}
              disabled={deleteLeadMutation.isPending}
              className="bg-red-600 hover:bg-red-700"
            >
              {deleteLeadMutation.isPending ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Deleting...
                </>
              ) : (
                'Delete'
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Sync All to CRM Confirmation Dialog */}
      <AlertDialog open={syncAllDialogOpen} onOpenChange={setSyncAllDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Sync All Leads to CRM</AlertDialogTitle>
            <AlertDialogDescription>
              This will sync all unsynced leads to your LeadSquared CRM account. Leads that are already synced will be skipped.
              <div className="mt-2 p-3 bg-blue-50 rounded-md text-blue-700 text-sm">
                This may take a few moments depending on the number of leads.
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={syncAllMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction 
              onClick={confirmSyncAll}
              disabled={syncAllMutation.isPending}
              className="bg-green-600 hover:bg-green-700"
            >
              {syncAllMutation.isPending ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Syncing...
                </>
              ) : (
                'Sync All'
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Lead Details Dialog */}
      <Dialog open={detailsDialogOpen} onOpenChange={setDetailsDialogOpen}>
        <DialogContent className="max-w-md max-h-[60vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Info className="w-5 h-5 text-blue-600" />
              Lead Details
            </DialogTitle>
            <DialogDescription>
              Complete information about this lead
            </DialogDescription>
          </DialogHeader>
          {selectedLeadDetails && (
            <div className="space-y-4 py-2">
              <div className="space-y-3">
                <h4 className="text-sm font-semibold text-gray-700 border-b pb-1">Contact Information</h4>
                <div className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <span className="text-gray-500">Name:</span>
                    <p className="font-medium">{selectedLeadDetails.name || '—'}</p>
                  </div>
                  <div>
                    <span className="text-gray-500">Email:</span>
                    <p className="font-medium">{selectedLeadDetails.email || '—'}</p>
                  </div>
                  <div>
                    <span className="text-gray-500">Phone:</span>
                    <p className="font-medium">{selectedLeadDetails.phone || '—'}</p>
                  </div>
                  <div>
                    <span className="text-gray-500">City:</span>
                    <p className="font-medium">{selectedLeadDetails.city || '—'}</p>
                  </div>
                </div>
              </div>

              <div className="space-y-3">
                <h4 className="text-sm font-semibold text-gray-700 border-b pb-1">Source Information</h4>
                <div className="space-y-2 text-sm">
                  {selectedLeadDetails.sourceUrl && (
                    <div>
                      <span className="text-gray-500">Page URL:</span>
                      <p className="font-medium text-xs break-all text-blue-600">{selectedLeadDetails.sourceUrl}</p>
                    </div>
                  )}
                  <div>
                    <span className="text-gray-500">Created:</span>
                    <p className="font-medium">{format(new Date(selectedLeadDetails.createdAt), "PPpp")}</p>
                  </div>
                </div>
              </div>

              <div className="space-y-3">
                <h4 className="text-sm font-semibold text-gray-700 border-b pb-1">LeadSquared Sync</h4>
                <div className="space-y-2 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="text-gray-500">Status:</span>
                    {selectedLeadDetails.leadsquaredSyncStatus === 'synced' ? (
                      <Badge className="bg-green-100 text-green-700">
                        <CheckCircle2 className="h-3 w-3 mr-1" />
                        Synced
                      </Badge>
                    ) : selectedLeadDetails.leadsquaredSyncStatus === 'failed' ? (
                      <Badge className="bg-red-100 text-red-700">
                        <XCircle className="h-3 w-3 mr-1" />
                        Failed
                      </Badge>
                    ) : (
                      <Badge className="bg-gray-100 text-gray-600">Not Synced</Badge>
                    )}
                  </div>
                  {selectedLeadDetails.leadsquaredLeadId && (
                    <div>
                      <span className="text-gray-500">LeadSquared ID:</span>
                      <div className="flex items-center gap-2 mt-1">
                        <code className="text-xs bg-gray-100 px-2 py-1 rounded font-mono">
                          {selectedLeadDetails.leadsquaredLeadId}
                        </code>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-6 w-6 p-0"
                          onClick={() => {
                            navigator.clipboard.writeText(selectedLeadDetails.leadsquaredLeadId || '');
                            toast({
                              title: "Copied!",
                              description: "LeadSquared ID copied to clipboard",
                            });
                          }}
                        >
                          <Copy className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                  )}
                  {selectedLeadDetails.leadsquaredSyncedAt && (
                    <div>
                      <span className="text-gray-500">Synced At:</span>
                      <p className="font-medium">{format(new Date(selectedLeadDetails.leadsquaredSyncedAt), "PPpp")}</p>
                    </div>
                  )}
                  {selectedLeadDetails.leadsquaredSyncError && (
                    <div>
                      <span className="text-gray-500">Error:</span>
                      <p className="text-red-600 text-sm mt-1 bg-red-50 p-3 rounded">{friendlySyncError(selectedLeadDetails.leadsquaredSyncError)}</p>
                      {friendlySyncError(selectedLeadDetails.leadsquaredSyncError) !== selectedLeadDetails.leadsquaredSyncError && (
                        <p className="text-gray-400 text-[10px] mt-1 italic">Technical: {selectedLeadDetails.leadsquaredSyncError}</p>
                      )}
                    </div>
                  )}
                  {(() => {
                    const payload = selectedLeadDetails.leadsquaredSyncPayload;
                    if (!payload || typeof payload !== 'object') return null;
                    const entries = Object.entries(payload as Record<string, unknown>);
                    if (entries.length === 0) return null;
                    return (
                      <div className="mt-3">
                        <span className="text-gray-500 block mb-2">Synced Fields:</span>
                        <div className="bg-gray-50 rounded-md p-3 space-y-1.5 max-h-48 overflow-y-auto">
                          {entries.map(([key, value]) => (
                            <div key={key} className="flex text-xs">
                              <span className="text-gray-600 font-mono min-w-[140px] flex-shrink-0">{key}:</span>
                              <span className="text-gray-800 break-all">{value != null ? String(value) : '—'}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>

              {selectedLeadDetails.topicsOfInterest && selectedLeadDetails.topicsOfInterest.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-sm font-semibold text-gray-700 border-b pb-1">Topics of Interest</h4>
                  <div className="flex flex-wrap gap-1">
                    {selectedLeadDetails.topicsOfInterest.map((topic, idx) => (
                      <Badge key={idx} variant="secondary" className="text-xs">{topic}</Badge>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-3">
                <h4 className="text-sm font-semibold text-gray-700 border-b pb-1">Internal IDs</h4>
                <div className="space-y-2 text-xs">
                  <div>
                    <span className="text-gray-500">Lead ID:</span>
                    <code className="ml-2 bg-gray-100 px-2 py-0.5 rounded font-mono">{selectedLeadDetails.id}</code>
                  </div>
                  {selectedLeadDetails.conversationId && (
                    <div>
                      <span className="text-gray-500">Conversation ID:</span>
                      <code className="ml-2 bg-gray-100 px-2 py-0.5 rounded font-mono">{selectedLeadDetails.conversationId}</code>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

          </div>
  );
}
