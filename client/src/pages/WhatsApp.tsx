import { useState, useEffect, useRef, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { MessageCircle, Settings, Users, Copy, Check, Phone, Mail, User, FileText, Image, Download, ExternalLink, MessagesSquare, ArrowLeft, Loader2, CheckCircle, XCircle, Plus, Trash2, GitBranch, Play, Pause, Edit, Info, GripVertical, RefreshCw, ChevronDown, ChevronLeft, ChevronRight, Sparkles, Clock, Inbox } from "lucide-react";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { format, formatDistanceToNow } from "date-fns";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

// Helper to parse UTC timestamps correctly
// PostgreSQL returns timestamps without timezone info, so we need to ensure they're interpreted as UTC
const parseUTCDate = (dateString: string | Date): Date => {
  if (dateString instanceof Date) return dateString;
  // If the string doesn't end with Z, append it to indicate UTC
  const utcString = dateString.endsWith('Z') ? dateString : dateString + 'Z';
  return new Date(utcString);
};
import { SidebarTrigger } from "@/components/ui/sidebar";

interface WhatsappSettings {
  whatsappEnabled: string;
  msg91AuthKey: string | null;
  whatsappNumber: string | null;
  extractionFields: string[];
  customPrompt: string | null;
  autoSyncToLeadsquared: boolean;
  webhookSecret: string | null;
  leadCaptureEnabled: boolean;
  requireName: boolean;
  requirePhone: boolean;
  requireEmail: boolean;
  minFieldsRequired: number;
  autoReplyEnabled: boolean;
  msg91IntegratedNumberId: string;
  newApplicationCooldownDays: number;
  phoneNumberLength: number;
  updateLeadEnabled: boolean;
}

interface WhatsappLead {
  id: string;
  senderPhone: string | null;
  senderName: string | null;
  customerName: string | null;
  customerPhone: string | null;
  customerEmail: string | null;
  loanAmount: string | null;
  loanType: string | null;
  address: string | null;
  notes: string | null;
  rawMessage: string | null;
  extractedData: Record<string, any> | null;
  status: string;
  receivedAt: string;
  createdAt: string;
  direction: 'incoming' | 'outgoing' | null;
  flowSessionId?: string | null;
  attachments?: WhatsappAttachment[];
}

interface WhatsappAttachment {
  id: string;
  fileName: string | null;
  fileType: string | null;
  mimeType: string | null;
  fileSize: number | null;
  filePath: string | null;
  caption: string | null;
}

interface JourneySummary {
  flow_session_id: string;
  flow_name: string;
  message_count: number;
  first_message_at: string;
  last_message_at: string;
}

interface ConversationSummary {
  sender_phone: string;
  session_id: number;
  sender_name: string | null;
  message_count: number;
  last_message_at: string;
  first_message_at: string;
  journeys: JourneySummary[];
}

interface WhatsappFlow {
  id: string;
  name: string;
  description: string | null;
  isActive: string;
  triggerKeyword: string | null;
  fallbackToAI: string;
  sessionTimeout: number | null;
  completionMessage: string | null;
  createdAt: string;
}

interface WhatsappFlowStep {
  id: string;
  flowId: string;
  stepKey: string;
  stepOrder: number;
  type: string;
  prompt: string;
  options: {
    buttons?: { id: string; title: string }[];
    dropdownItems?: { id: string; title: string }[];
    sections?: { title: string; rows: { id: string; title: string; description?: string }[] }[];
    buttonText?: string;
    requiredFields?: string[];
    selectedFields?: { fieldKey: string; fieldLabel: string; isRequired: boolean }[];
    documentTypes?: { docType: string; label: string; isMandatory: boolean }[];
  } | null;
  nextStepMapping: Record<string, string> | null;
  defaultNextStep: string | null;
  saveToField: string | null;
  paused: boolean;
}

interface LeadField {
  id: string;
  fieldKey: string;
  fieldLabel: string;
  fieldType: string;
  isRequired: boolean;
  isDefault: boolean;
  isEnabled: boolean;
  displayOrder: number;
}

interface SelectedConversation {
  senderPhone: string;
  sessionStart: string;
  sessionEnd: string;
  senderName: string | null;
  flowSessionId?: string;
  journeyName?: string;
}

export default function WhatsApp() {
  const [location, setLocation] = useLocation();
  const [copied, setCopied] = useState(false);
  const [selectedLead, setSelectedLead] = useState<WhatsappLead | null>(null);
  const [expandedConversations, setExpandedConversations] = useState<Set<string>>(new Set());
  const [journeyVisibleCount, setJourneyVisibleCount] = useState<Record<string, number>>({});
  const [leadDetailOpen, setLeadDetailOpen] = useState(false);
  const [documentsDialogLead, setDocumentsDialogLead] = useState<WhatsappLead | null>(null);
  const [documentsDialogAttachments, setDocumentsDialogAttachments] = useState<any[]>([]);
  const [selectedConversation, setSelectedConversation] = useState<SelectedConversation | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const [allMessages, setAllMessages] = useState<WhatsappLead[]>([]);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const isInitialLoadRef = useRef(true);
  const { toast } = useToast();

  const currentPage = location.includes("whatsapp-conversations") 
    ? "conversations" 
    : location.includes("whatsapp-lead-capture-settings")
    ? "lead-capture-settings"
    : location.includes("whatsapp-flows")
    ? "flows"
    : location.includes("whatsapp-leads") 
    ? "leads" 
    : "settings";

  const [msg91AuthKey, setMsg91AuthKey] = useState("");
  const [whatsappNumber, setWhatsappNumber] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");
  const [autoSync, setAutoSync] = useState(false);
  const [leadCaptureEnabled, setLeadCaptureEnabled] = useState(true);
  const [requireName, setRequireName] = useState(false);
  const [requirePhone, setRequirePhone] = useState(false);
  const [requireEmail, setRequireEmail] = useState(false);
  const [autoReplyEnabled, setAutoReplyEnabled] = useState(false);
  const [newApplicationCooldownDays, setNewApplicationCooldownDays] = useState(7);
  const [leadsPage, setLeadsPage] = useState(1);
  const [leadToDelete, setLeadToDelete] = useState<WhatsappLead | null>(null);
  const [conversationToDelete, setConversationToDelete] = useState<ConversationSummary | null>(null);
  const leadsPerPage = 10;
  const [msg91IntegratedNumberId, setMsg91IntegratedNumberId] = useState("");

  const { data: settingsData, isLoading: settingsLoading } = useQuery({
    queryKey: ["/api/whatsapp/settings"],
    queryFn: async () => {
      const res = await fetch("/api/whatsapp/settings", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch settings");
      return res.json() as Promise<{ settings: WhatsappSettings; webhookUrl: string; webhookSecret?: string }>;
    },
  });

  const { data: leadsData, isLoading: leadsLoading } = useQuery({
    queryKey: ["/api/whatsapp/leads", leadsPage],
    queryFn: async () => {
      const offset = (leadsPage - 1) * leadsPerPage;
      const res = await fetch(`/api/whatsapp/leads?limit=${leadsPerPage}&offset=${offset}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch leads");
      return res.json() as Promise<{ leads: WhatsappLead[]; total: number }>;
    },
  });

  const deleteLeadMutation = useMutation({
    mutationFn: async (leadId: string) => {
      const res = await fetch(`/api/whatsapp/leads/${leadId}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to delete lead");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/whatsapp/leads"] });
      toast({ title: "Lead deleted successfully" });
      setLeadToDelete(null);
    },
    onError: (error: Error) => {
      toast({ title: "Failed to delete lead", description: error.message, variant: "destructive" });
    },
  });

  const deleteConversationMutation = useMutation({
    mutationFn: async (conv: ConversationSummary) => {
      const params = new URLSearchParams();
      params.set('sessionStart', conv.first_message_at);
      params.set('sessionEnd', conv.last_message_at);
      const res = await fetch(`/api/whatsapp/conversations/${encodeURIComponent(conv.sender_phone)}?${params.toString()}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to delete conversation");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/whatsapp/conversations"] });
      queryClient.invalidateQueries({ queryKey: ["/api/whatsapp/leads"] });
      toast({ title: "Session deleted successfully" });
      setConversationToDelete(null);
      if (selectedConversation?.senderPhone === conversationToDelete?.sender_phone) {
        setSelectedConversation(null);
      }
    },
    onError: (error: Error) => {
      toast({ title: "Failed to delete session", description: error.message, variant: "destructive" });
    },
  });

  const { data: leadDetailData } = useQuery({
    queryKey: ["/api/whatsapp/leads", selectedLead?.id],
    queryFn: async () => {
      if (!selectedLead?.id) return null;
      const res = await fetch(`/api/whatsapp/leads/${selectedLead.id}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch lead details");
      return res.json() as Promise<{ lead: WhatsappLead; attachments: WhatsappAttachment[] }>;
    },
    enabled: !!selectedLead?.id,
  });

  const { data: conversationsData, isLoading: conversationsLoading } = useQuery({
    queryKey: ["/api/whatsapp/conversations"],
    queryFn: async () => {
      const res = await fetch("/api/whatsapp/conversations", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch conversations");
      return res.json() as Promise<{ conversations: ConversationSummary[]; total: number }>;
    },
  });

  const { data: conversationMessagesData, isLoading: messagesLoading, refetch: refetchMessages, isFetching: messagesRefetching } = useQuery({
    queryKey: ["/api/whatsapp/conversations", selectedConversation?.senderPhone, selectedConversation?.flowSessionId, selectedConversation?.sessionStart, selectedConversation?.sessionEnd],
    queryFn: async () => {
      if (!selectedConversation) return null;
      let url = `/api/whatsapp/conversations/${encodeURIComponent(selectedConversation.senderPhone)}`;
      const params = new URLSearchParams();
      if (selectedConversation.flowSessionId) {
        params.set('flowSessionId', selectedConversation.flowSessionId);
      } else if (selectedConversation.sessionStart && selectedConversation.sessionEnd) {
        params.set('sessionStart', selectedConversation.sessionStart);
        params.set('sessionEnd', selectedConversation.sessionEnd);
      }
      params.set('limit', '20');
      if (params.toString()) {
        url += `?${params.toString()}`;
      }
      const res = await fetch(url, { 
        credentials: "include",
        headers: {
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache'
        }
      });
      if (!res.ok) throw new Error("Failed to fetch conversation messages");
      return res.json() as Promise<{ 
        messages: WhatsappLead[]; 
        senderName: string | null;
        flowSessions: { id: string; flowName: string; createdAt: string | null }[];
        hasMore: boolean;
        oldestTimestamp: string | null;
      }>;
    },
    enabled: !!selectedConversation,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  // Lead Fields Query
  const { data: leadFieldsData, isLoading: leadFieldsLoading } = useQuery({
    queryKey: ["/api/whatsapp/lead-fields"],
    queryFn: async () => {
      const res = await fetch("/api/whatsapp/lead-fields", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch lead fields");
      return res.json() as Promise<{ fields: LeadField[] }>;
    },
  });

  const displayedLeadFields = useMemo(() => {
    return (leadFieldsData?.fields || [])
      .filter((f: LeadField) => f.isEnabled)
      .sort((a: LeadField, b: LeadField) => a.displayOrder - b.displayOrder)
      .slice(0, 2);
  }, [leadFieldsData]);

  const getLeadFieldValue = (lead: WhatsappLead, fieldKey: string): string | null => {
    const directMap: Record<string, string | null | undefined> = {
      customer_name: lead.customerName,
      customer_phone: lead.customerPhone,
      customer_email: lead.customerEmail,
      loan_amount: lead.loanAmount,
      loan_type: lead.loanType,
      address: lead.address,
      notes: lead.notes,
    };
    if (fieldKey in directMap) return directMap[fieldKey] ?? null;
    return (lead.extractedData as Record<string, any>)?.[fieldKey] ?? null;
  };

  // State for add/edit field dialog
  const [showAddFieldDialog, setShowAddFieldDialog] = useState(false);
  const [newFieldLabel, setNewFieldLabel] = useState("");
  const [newFieldType, setNewFieldType] = useState("text");

  const updateSettingsMutation = useMutation({
    mutationFn: async (data: Partial<WhatsappSettings>) => {
      return await apiRequest("PUT", "/api/whatsapp/settings", data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/whatsapp/settings"] });
      toast({
        title: "Settings saved",
        description: "WhatsApp settings have been updated successfully.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to save settings",
        variant: "destructive",
      });
    },
  });

  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);

  const testConnectionMutation = useMutation({
    mutationFn: async () => {
      setTestResult(null);
      const res = await fetch("/api/whatsapp/test-connection", {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ message: "Connection test failed" }));
        throw new Error(errorData.message || errorData.error || "Connection test failed");
      }
      return res.json() as Promise<{ success: boolean; message: string }>;
    },
    onSuccess: (data) => {
      setTestResult(data);
      toast({
        title: data.success ? "Connection Successful" : "Connection Failed",
        description: data.message,
        variant: data.success ? "default" : "destructive",
      });
    },
    onError: (error: any) => {
      setTestResult({ success: false, message: error.message || "Test failed" });
      toast({
        title: "Error",
        description: error.message || "Failed to test connection",
        variant: "destructive",
      });
    },
  });

  // Lead Field Mutations
  const createFieldMutation = useMutation({
    mutationFn: async (data: { fieldKey: string; fieldLabel: string; fieldType: string }) => {
      return await apiRequest("POST", "/api/whatsapp/lead-fields", data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/whatsapp/lead-fields"] });
      setShowAddFieldDialog(false);
      setNewFieldLabel("");
      setNewFieldType("text");
      toast({ title: "Field added", description: "New lead field has been created." });
    },
    onError: (error: any) => {
      toast({ title: "Error", description: error.message || "Failed to create field", variant: "destructive" });
    },
  });

  const updateFieldMutation = useMutation({
    mutationFn: async ({ fieldId, ...data }: { fieldId: string; isEnabled?: boolean; isRequired?: boolean }) => {
      return await apiRequest("PUT", `/api/whatsapp/lead-fields/${fieldId}`, data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/whatsapp/lead-fields"] });
    },
    onError: (error: any) => {
      toast({ title: "Error", description: error.message || "Failed to update field", variant: "destructive" });
    },
  });

  const deleteFieldMutation = useMutation({
    mutationFn: async (fieldId: string) => {
      return await apiRequest("DELETE", `/api/whatsapp/lead-fields/${fieldId}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/whatsapp/lead-fields"] });
      toast({ title: "Field deleted", description: "Lead field has been removed." });
    },
    onError: (error: any) => {
      toast({ title: "Error", description: error.message || "Failed to delete field", variant: "destructive" });
    },
  });

  // Initialize form state from settings data
  useEffect(() => {
    if (settingsData?.settings) {
      const settings = settingsData.settings;
      setAutoSync(settings.autoSyncToLeadsquared ?? false);
      setLeadCaptureEnabled(settings.leadCaptureEnabled ?? true);
      setRequireName(settings.requireName ?? false);
      setRequirePhone(settings.requirePhone ?? false);
      setRequireEmail(settings.requireEmail ?? false);
      setAutoReplyEnabled(settings.autoReplyEnabled ?? false);
      setMsg91IntegratedNumberId(settings.msg91IntegratedNumberId ?? "");
      setNewApplicationCooldownDays(settings.newApplicationCooldownDays ?? 7);
    }
  }, [settingsData]);

  useEffect(() => {
    if (selectedConversation) {
      setAllMessages([]);
      setHasMoreMessages(false);
      setLoadingOlderMessages(false);
      isInitialLoadRef.current = true;
    }
  }, [selectedConversation]);

  useEffect(() => {
    if (conversationMessagesData?.messages?.length && isInitialLoadRef.current) {
      setAllMessages(conversationMessagesData.messages);
      setHasMoreMessages(conversationMessagesData.hasMore ?? false);
    }
  }, [conversationMessagesData]);

  useEffect(() => {
    if (allMessages.length > 0 && isInitialLoadRef.current) {
      const timer = setTimeout(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: "auto" });
        isInitialLoadRef.current = false;
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [allMessages]);

  const loadOlderMessages = async () => {
    if (!selectedConversation || !allMessages.length || loadingOlderMessages || !hasMoreMessages) return;
    setLoadingOlderMessages(true);
    try {
      const oldestTimestamp = allMessages[0].receivedAt;
      let url = `/api/whatsapp/conversations/${encodeURIComponent(selectedConversation.senderPhone)}`;
      const params = new URLSearchParams();
      if (selectedConversation.flowSessionId) {
        params.set('flowSessionId', selectedConversation.flowSessionId);
      } else if (selectedConversation.sessionStart && selectedConversation.sessionEnd) {
        params.set('sessionStart', selectedConversation.sessionStart);
        params.set('sessionEnd', selectedConversation.sessionEnd);
      }
      params.set('limit', '20');
      params.set('before', oldestTimestamp);
      url += `?${params.toString()}`;

      const container = messagesContainerRef.current;
      const prevScrollHeight = container?.scrollHeight || 0;

      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch older messages");
      const data = await res.json() as { messages: WhatsappLead[]; hasMore: boolean; oldestTimestamp: string | null };

      setAllMessages(prev => [...data.messages, ...prev]);
      setHasMoreMessages(data.hasMore);

      requestAnimationFrame(() => {
        if (container) {
          container.scrollTop = container.scrollHeight - prevScrollHeight;
        }
      });
    } catch (error) {
      console.error("Error loading older messages:", error);
    } finally {
      setLoadingOlderMessages(false);
    }
  };

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const handleScroll = () => {
      if (container.scrollTop < 50 && hasMoreMessages && !loadingOlderMessages) {
        loadOlderMessages();
      }
    };
    container.addEventListener('scroll', handleScroll);
    return () => container.removeEventListener('scroll', handleScroll);
  }, [hasMoreMessages, loadingOlderMessages, allMessages, selectedConversation]);

  const handleSaveSettings = () => {
    updateSettingsMutation.mutate({
      msg91AuthKey: msg91AuthKey || settingsData?.settings.msg91AuthKey,
      whatsappNumber: whatsappNumber || settingsData?.settings.whatsappNumber,
      customPrompt: customPrompt || settingsData?.settings.customPrompt,
      autoSyncToLeadsquared: autoSync,
      leadCaptureEnabled,
      requireName,
      requirePhone,
      requireEmail,
      minFieldsRequired: 1, // Hardcoded to 1 - not user configurable
      autoReplyEnabled,
      msg91IntegratedNumberId,
    });
  };

  const handleCopyWebhook = () => {
    if (settingsData?.webhookUrl) {
      const fullUrl = settingsData.settings?.webhookSecret 
        ? `${settingsData.webhookUrl}?secret=${settingsData.settings.webhookSecret}`
        : settingsData.webhookUrl;
      navigator.clipboard.writeText(fullUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      toast({
        title: "Copied",
        description: "Webhook URL copied to clipboard",
      });
    }
  };

  const handleViewLead = (lead: WhatsappLead) => {
    setSelectedLead(lead);
    setLeadDetailOpen(true);
  };

  const hasDocuments = (lead: any) => {
    if ((lead as any).attachmentCount > 0) return true;
    if (!lead.extractedData) return false;
    const data = lead.extractedData as Record<string, any>;
    return !!data.bank_statement_password;
  };

  const getStatusBadge = (status: string) => {
    const variants: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
      new: "default",
      processing: "secondary",
      completed: "outline",
      rejected: "destructive",
    };
    return <Badge variant={variants[status] || "default"}>{status}</Badge>;
  };

  const pageTitle = currentPage === "conversations" 
    ? "WhatsApp Conversations" 
    : currentPage === "leads" 
    ? "WhatsApp Leads" 
    : currentPage === "lead-capture-settings"
    ? "WA Lead Capture Settings"
    : "WhatsApp Settings";

  const pageIcon = currentPage === "conversations" 
    ? <MessagesSquare className="h-6 w-6 text-green-600" />
    : currentPage === "leads" 
    ? <Users className="h-6 w-6 text-green-600" />
    : currentPage === "lead-capture-settings"
    ? <Settings className="h-6 w-6 text-green-600" />
    : <Settings className="h-6 w-6 text-green-600" />;

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white border-b px-4 py-3 flex items-center gap-4">
        <SidebarTrigger />
        {currentPage === "flows" && (
          <div className="flex items-center gap-2">
            <div className="p-1 rounded-lg bg-green-500">
              <MessageCircle className="w-4 h-4 text-white" />
            </div>
            <h1 className="text-lg font-semibold">WhatsApp AI Flows</h1>
          </div>
        )}
        {currentPage === "conversations" && (
          <div className="flex items-center gap-2">
            <div className="p-1 rounded-lg bg-green-500">
              <MessagesSquare className="w-4 h-4 text-white" />
            </div>
            <h1 className="text-lg font-semibold">WhatsApp Conversations</h1>
          </div>
        )}
      </header>

      <div className="p-6">
        {currentPage === "settings" && (
            <div className="space-y-6">
              <Card className="border-green-200 bg-green-50/30">
                <CardContent className="pt-6">
                  <div className="flex items-center justify-between">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <MessageCircle className="h-5 w-5 text-green-600" />
                        <h3 className="text-lg font-semibold">WhatsApp AI Agent</h3>
                      </div>
                      <p className="text-sm text-gray-600">
                        Enable or disable the WhatsApp AI Agent for this business. When disabled, incoming messages will not be processed.
                      </p>
                    </div>
                    <Switch
                      checked={settingsData?.settings?.whatsappEnabled !== "false"}
                      onCheckedChange={(checked) => {
                        updateSettingsMutation.mutate({ whatsappEnabled: checked ? "true" : "false" } as any);
                      }}
                    />
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Webhook URL</CardTitle>
                  <CardDescription>
                    Copy this URL and configure it in your MSG91 dashboard to receive WhatsApp messages.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="flex items-center gap-2">
                    <Input
                      value={settingsData?.settings?.webhookSecret 
                        ? `${settingsData.webhookUrl}?secret=${settingsData.settings.webhookSecret}`
                        : (settingsData?.webhookUrl || "Loading...")}
                      readOnly
                      className="font-mono text-sm"
                    />
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={handleCopyWebhook}
                      disabled={!settingsData?.webhookUrl}
                    >
                      {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                    </Button>
                  </div>
                  <p className="text-sm text-gray-500 mt-2">
                    In MSG91: Go to WhatsApp → Webhook (New) → Add this URL (includes security token)
                  </p>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>MSG91 Settings</CardTitle>
                  <CardDescription>
                    Configure your MSG91 credentials for receiving and processing WhatsApp messages.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="authKey">MSG91 Auth Key</Label>
                      <Input
                        id="authKey"
                        type="password"
                        placeholder={settingsData?.settings.msg91AuthKey ? "••••••••" : "Enter your MSG91 auth key"}
                        value={msg91AuthKey}
                        onChange={(e) => setMsg91AuthKey(e.target.value)}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="whatsappNumber">WhatsApp Number</Label>
                      <Input
                        id="whatsappNumber"
                        placeholder={settingsData?.settings.whatsappNumber || "+1234567890"}
                        value={whatsappNumber}
                        onChange={(e) => setWhatsappNumber(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="customPrompt">Custom Extraction Prompt (Optional)</Label>
                    <Textarea
                      id="customPrompt"
                      placeholder="Override the default AI prompt for extracting lead information..."
                      value={customPrompt}
                      onChange={(e) => setCustomPrompt(e.target.value)}
                      rows={4}
                    />
                    <p className="text-xs text-gray-500">
                      Leave empty to use the default extraction prompt that handles name, phone, email, loan amount, and address.
                    </p>
                  </div>

                  <div className="flex items-center justify-between pt-2">
                    <div className="space-y-0.5">
                      <Label>Auto-sync to LeadSquared</Label>
                      <p className="text-sm text-gray-500">
                        Automatically push captured leads to LeadSquared CRM
                      </p>
                    </div>
                    <Switch
                      checked={autoSync}
                      onCheckedChange={setAutoSync}
                    />
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>AI Auto-Reply</CardTitle>
                  <CardDescription>
                    Enable AI to automatically respond to incoming WhatsApp messages using your business context and knowledge base.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="space-y-0.5">
                      <Label>Enable AI Auto-Reply</Label>
                      <p className="text-sm text-gray-500">
                        AI will respond to every incoming message using your training data
                      </p>
                    </div>
                    <Switch
                      checked={autoReplyEnabled}
                      onCheckedChange={setAutoReplyEnabled}
                    />
                  </div>

                  {autoReplyEnabled && (
                    <div className="space-y-2">
                      <Label htmlFor="integratedNumberId">MSG91 Integrated Number ID</Label>
                      <Input
                        id="integratedNumberId"
                        placeholder="Enter your MSG91 Integrated Number ID"
                        value={msg91IntegratedNumberId}
                        onChange={(e) => setMsg91IntegratedNumberId(e.target.value)}
                      />
                      <p className="text-sm text-gray-500">
                        Find this in your MSG91 dashboard under WhatsApp &gt; Integrated Numbers
                      </p>
                    </div>
                  )}

                </CardContent>
              </Card>

              <Card>
                <CardContent className="pt-6">
                  <div className="flex gap-3 items-center">
                    <Button
                      onClick={handleSaveSettings}
                      disabled={updateSettingsMutation.isPending}
                    >
                      {updateSettingsMutation.isPending ? "Saving..." : "Save Settings"}
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => testConnectionMutation.mutate()}
                      disabled={testConnectionMutation.isPending || !settingsData?.settings.msg91AuthKey}
                    >
                      {testConnectionMutation.isPending ? (
                        <>
                          <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                          Testing...
                        </>
                      ) : (
                        "Test Connection"
                      )}
                    </Button>
                    {testResult && (
                      <div className={`flex items-center gap-1 text-sm ${testResult.success ? 'text-green-600' : 'text-red-600'}`}>
                        {testResult.success ? <CheckCircle className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
                        <span>{testResult.success ? 'Connected' : 'Failed'}</span>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>How It Works</CardTitle>
                </CardHeader>
                <CardContent>
                  <ol className="list-decimal list-inside space-y-2 text-sm text-gray-600">
                    <li>Salesman sends customer details via WhatsApp to your business number</li>
                    <li>MSG91 forwards the message to your webhook URL</li>
                    <li>AI extracts customer information (name, phone, email, loan details)</li>
                    <li>Lead is stored in your dashboard with any attached documents</li>
                    <li>Optionally synced to LeadSquared for follow-up</li>
                  </ol>
                </CardContent>
              </Card>

            </div>
        )}

        {currentPage === "flows" && (
          <div className="space-y-6">
            <FlowBuilderSection />
          </div>
        )}

        {currentPage === "conversations" && (
          selectedConversation ? (
              <div className="bg-white rounded-2xl shadow-sm border overflow-hidden">
                {/* Elegant Header */}
                <div className="bg-gradient-to-r from-emerald-600 to-emerald-500 px-6 py-4">
                  <div className="flex items-center gap-4">
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setSelectedConversation(null)}
                      className="text-white hover:bg-white/20 rounded-full"
                    >
                      <ArrowLeft className="h-5 w-5" />
                    </Button>
                    <div className={`w-12 h-12 ${selectedConversation.journeyName ? 'bg-purple-400/40' : 'bg-white/20'} backdrop-blur rounded-full flex items-center justify-center`}>
                      {selectedConversation.journeyName ? (
                        <Sparkles className="h-6 w-6 text-white" />
                      ) : (
                        <span className="text-xl font-semibold text-white">
                          {(selectedConversation.senderName || selectedConversation.senderPhone)?.[0]?.toUpperCase() || 'A'}
                        </span>
                      )}
                    </div>
                    <div className="flex-1">
                      {selectedConversation.journeyName ? (
                        <>
                          <h2 className="text-lg font-semibold text-white">
                            {selectedConversation.journeyName}
                          </h2>
                          <p className="text-emerald-100 text-sm">
                            {selectedConversation.senderName || selectedConversation.senderPhone}
                          </p>
                        </>
                      ) : (
                        <>
                          <h2 className="text-lg font-semibold text-white">
                            {selectedConversation.senderName || selectedConversation.senderPhone}
                          </h2>
                          <p className="text-emerald-100 text-sm">
                            {selectedConversation.senderName && `${selectedConversation.senderPhone} `}
                          </p>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => refetchMessages()}
                        disabled={messagesRefetching}
                        className="text-white hover:bg-white/20 rounded-full"
                        title="Refresh messages"
                      >
                        <RefreshCw className={`h-4 w-4 ${messagesRefetching ? 'animate-spin' : ''}`} />
                      </Button>
                      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/20 backdrop-blur text-white text-xs font-medium">
                        <MessageCircle className="h-3.5 w-3.5" />
                        {format(parseUTCDate(selectedConversation.sessionStart), "MMM d, yyyy")}
                      </span>
                    </div>
                  </div>
                </div>
                
                {/* Chat Messages Area */}
                <div ref={messagesContainerRef} className="bg-[#f0f2f5] min-h-[500px] max-h-[calc(100vh-280px)] overflow-y-auto" style={{ fontFamily: "'Poppins', sans-serif" }}>
                  {messagesLoading ? (
                    <div className="flex items-center justify-center h-64">
                      <div className="text-center">
                        <Loader2 className="h-8 w-8 animate-spin text-emerald-500 mx-auto mb-2" />
                        <p className="text-gray-500 text-sm">Loading messages...</p>
                      </div>
                    </div>
                  ) : !allMessages.length ? (
                    <div className="flex items-center justify-center h-64">
                      <div className="text-center">
                        <MessageCircle className="h-12 w-12 text-gray-300 mx-auto mb-3" />
                        <p className="text-gray-500">No messages in this session</p>
                      </div>
                    </div>
                  ) : (
                    <div className="p-4 space-y-1">
                      {loadingOlderMessages && (
                        <div className="flex items-center justify-center py-3">
                          <Loader2 className="h-5 w-5 animate-spin text-emerald-500 mr-2" />
                          <span className="text-gray-500 text-sm">Loading older messages...</span>
                        </div>
                      )}
                      {/* Date Header */}
                      <div className="flex justify-center mb-4">
                        <span className="px-4 py-1.5 bg-white rounded-full text-xs font-medium text-gray-600 shadow-sm">
                          {format(parseUTCDate(allMessages[0]?.receivedAt || selectedConversation.sessionStart), "EEEE, MMMM d, yyyy")}
                        </span>
                      </div>
                      
                      {allMessages.map((msg, index) => {
                        const isOutgoing = msg.direction === 'outgoing';
                        const prevMsg = allMessages[index - 1];
                        const showDateSeparator = prevMsg && 
                          format(parseUTCDate(msg.receivedAt), "yyyy-MM-dd") !== 
                          format(parseUTCDate(prevMsg.receivedAt), "yyyy-MM-dd");
                        
                        return (
                          <div key={msg.id}>
                            {showDateSeparator && (
                              <div className="flex justify-center my-4">
                                <span className="px-4 py-1.5 bg-white rounded-full text-xs font-medium text-gray-600 shadow-sm">
                                  {format(parseUTCDate(msg.receivedAt), "EEEE, MMMM d, yyyy")}
                                </span>
                              </div>
                            )}
                            <div className={`flex ${isOutgoing ? 'justify-end' : 'justify-start'} mb-1`}>
                              <div
                                className={`relative max-w-[75%] px-3 py-2 rounded-2xl shadow-sm ${
                                  isOutgoing 
                                    ? 'text-gray-800 rounded-br-md' 
                                    : 'bg-white text-gray-800 rounded-bl-md'
                                }`}
                                style={isOutgoing ? { background: 'linear-gradient(135deg, #dbeafe 0%, #bfdbfe 50%, #93c5fd 100%)' } : {}}
                              >
                                {/* Attachments */}
                                {msg.attachments && msg.attachments.length > 0 && (
                                  <div className="space-y-2 mb-2">
                                    {msg.attachments.map((att) => (
                                      <div key={att.id}>
                                        {att.fileType === 'image' && att.filePath && (
                                          <a href={att.filePath} target="_blank" rel="noopener noreferrer">
                                            <img 
                                              src={att.filePath} 
                                              alt={att.caption || att.fileName || 'Image'} 
                                              className="max-w-full max-h-48 rounded-xl cursor-pointer hover:opacity-90 transition-opacity"
                                            />
                                          </a>
                                        )}
                                        {att.fileType !== 'image' && att.filePath && (
                                          <a 
                                            href={att.filePath} 
                                            target="_blank" 
                                            rel="noopener noreferrer"
                                            className={`flex items-center gap-2 p-2.5 rounded-xl ${
                                              isOutgoing ? 'bg-blue-600/20' : 'bg-gray-100'
                                            }`}
                                          >
                                            <FileText className="h-5 w-5 text-blue-600" />
                                            <span className="text-sm underline text-blue-600">
                                              {att.fileName || 'Download file'}
                                            </span>
                                          </a>
                                        )}
                                        {att.caption && (
                                          <p className="text-xs mt-1 text-gray-500">
                                            {att.caption}
                                          </p>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                                
                                {/* Message Text */}
                                {msg.rawMessage && (
                                  <p className="text-[17px] leading-relaxed whitespace-pre-wrap">{msg.rawMessage}</p>
                                )}
                                {/* Fallback for empty incoming messages (old document uploads without rawMessage) */}
                                {!msg.rawMessage && (!msg.attachments || msg.attachments.length === 0) && !isOutgoing && (
                                  <p className="text-[15px] text-gray-400 italic">📎 Document uploaded</p>
                                )}
                                
                                {/* Timestamp */}
                                <div className={`flex items-center justify-end gap-1 mt-1 ${
                                  isOutgoing ? 'text-emerald-700' : 'text-gray-400'
                                }`}>
                                  <span className="text-[11px]">
                                    {format(parseUTCDate(msg.receivedAt), "h:mm a")}
                                  </span>
                                  {isOutgoing && (
                                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      <div ref={messagesEndRef} />
                    </div>
                  )}
                </div>
                
                {/* Footer */}
                <div className="bg-white border-t px-6 py-3">
                  <p className="text-center text-xs text-gray-400">
                    This is a view-only conversation history
                  </p>
                </div>
              </div>
            ) : (
              <div className="bg-white rounded-2xl shadow-sm border overflow-hidden">
                {/* Header */}
                <div className="bg-gradient-to-r from-emerald-600 to-emerald-500 px-6 py-5">
                  <h2 className="text-xl font-semibold text-white">Conversations</h2>
                  <p className="text-emerald-100 text-sm mt-1">View message history from WhatsApp</p>
                </div>
                
                {/* Conversation List */}
                <div className="divide-y">
                  {conversationsLoading ? (
                    <div className="flex items-center justify-center py-16">
                      <div className="text-center">
                        <Loader2 className="h-8 w-8 animate-spin text-emerald-500 mx-auto mb-2" />
                        <p className="text-gray-500 text-sm">Loading conversations...</p>
                      </div>
                    </div>
                  ) : !conversationsData?.conversations.length ? (
                    <div className="flex items-center justify-center py-16">
                      <div className="text-center">
                        <div className="w-20 h-20 bg-gray-100 rounded-full flex items-center justify-center mx-auto mb-4">
                          <MessagesSquare className="h-10 w-10 text-gray-300" />
                        </div>
                        <p className="text-gray-600 font-medium">No conversations yet</p>
                        <p className="text-gray-400 text-sm mt-1">Received WhatsApp messages will appear here</p>
                      </div>
                    </div>
                  ) : (
                    conversationsData.conversations.map((conversation) => {
                      const sessionKey = `${conversation.sender_phone}-${conversation.session_id}`;
                      const sessionDate = format(parseUTCDate(conversation.first_message_at), "MMM d, yyyy");
                      const isToday = format(parseUTCDate(conversation.last_message_at), "yyyy-MM-dd") === format(new Date(), "yyyy-MM-dd");
                      const hasJourneys = conversation.journeys && conversation.journeys.length > 0;
                      const isExpanded = expandedConversations.has(sessionKey);
                      
                      return (
                        <div key={sessionKey}>
                          <div
                            className="flex items-center gap-4 px-6 py-4 hover:bg-gray-50 cursor-pointer transition-all duration-200 group"
                            onClick={() => setSelectedConversation({
                              senderPhone: conversation.sender_phone,
                              sessionStart: conversation.first_message_at,
                              sessionEnd: conversation.last_message_at,
                              senderName: conversation.sender_name
                            })}
                          >
                            {/* Expand/Collapse button for journeys */}
                            {hasJourneys && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setExpandedConversations(prev => {
                                    const newSet = new Set(prev);
                                    if (newSet.has(sessionKey)) {
                                      newSet.delete(sessionKey);
                                    } else {
                                      newSet.add(sessionKey);
                                    }
                                    return newSet;
                                  });
                                }}
                                className="p-1 hover:bg-gray-200 rounded transition-colors"
                              >
                                <ChevronDown className={`h-4 w-4 text-gray-500 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
                              </button>
                            )}
                            {!hasJourneys && <div className="w-6" />}
                            
                            {/* Avatar */}
                            <div className="relative">
                              <div className="w-14 h-14 bg-gradient-to-br from-emerald-400 to-emerald-600 rounded-full flex items-center justify-center shadow-md group-hover:shadow-lg transition-shadow">
                                <span className="text-xl font-semibold text-white">
                                  {(conversation.sender_name || conversation.sender_phone)?.[0]?.toUpperCase() || 'A'}
                                </span>
                              </div>
                              <div className="absolute -bottom-0.5 -right-0.5 w-4 h-4 bg-emerald-500 rounded-full border-2 border-white"></div>
                            </div>
                            
                            {/* Contact Info */}
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between mb-1">
                                <h3 className="font-semibold text-gray-900 truncate">
                                  {conversation.sender_name || conversation.sender_phone}
                                </h3>
                                <span className={`text-xs font-medium ${isToday ? 'text-emerald-600' : 'text-gray-400'}`}>
                                  {isToday ? format(parseUTCDate(conversation.last_message_at), "h:mm a") : sessionDate}
                                </span>
                              </div>
                              <div className="flex items-center justify-between">
                                <p className="text-sm text-gray-500 truncate">
                                  {conversation.sender_name && conversation.sender_phone}
                                </p>
                                <div className="flex items-center gap-2">
                                  {hasJourneys && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-purple-100 text-purple-700 text-xs font-medium">
                                      {conversation.journeys.length} {conversation.journeys.length === 1 ? 'journey' : 'journeys'}
                                    </span>
                                  )}
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 text-xs font-medium">
                                    {conversation.message_count} {conversation.message_count === 1 ? 'msg' : 'msgs'}
                                  </span>
                                </div>
                              </div>
                            </div>
                            
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setConversationToDelete(conversation);
                              }}
                              className="p-1.5 rounded-md hover:bg-red-100 text-gray-400 hover:text-red-600 opacity-0 group-hover:opacity-100 transition-all"
                              title="Delete conversation"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                            
                            {/* Arrow indicator */}
                            <ArrowLeft className="h-5 w-5 text-gray-300 rotate-180 opacity-0 group-hover:opacity-100 transition-opacity" />
                          </div>
                          
                          {/* Nested Journey Items */}
                          {hasJourneys && isExpanded && (() => {
                            const visibleCount = journeyVisibleCount[sessionKey] || 10;
                            const visibleJourneys = conversation.journeys.slice(0, visibleCount);
                            const hasMore = conversation.journeys.length > visibleCount;
                            return (
                            <div className="border-l-2 border-purple-200 ml-10 bg-gray-50">
                              {visibleJourneys.map((journey) => {
                                const journeyTime = format(parseUTCDate(journey.first_message_at), "MMM d, h:mm a");
                                return (
                                  <div
                                    key={journey.flow_session_id}
                                    className="flex items-center gap-3 px-6 py-3 hover:bg-purple-50 cursor-pointer transition-all duration-200 group"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setSelectedConversation({
                                        senderPhone: conversation.sender_phone,
                                        sessionStart: journey.first_message_at,
                                        sessionEnd: journey.last_message_at,
                                        senderName: conversation.sender_name,
                                        flowSessionId: journey.flow_session_id,
                                        journeyName: journey.flow_name
                                      });
                                    }}
                                  >
                                    {/* Journey icon */}
                                    <div className="w-8 h-8 bg-gradient-to-br from-purple-400 to-purple-600 rounded-full flex items-center justify-center shadow-sm">
                                      <Sparkles className="h-4 w-4 text-white" />
                                    </div>
                                    
                                    {/* Journey Info */}
                                    <div className="flex-1 min-w-0">
                                      <div className="flex items-center gap-2">
                                        <span className="font-medium text-purple-800 text-sm">
                                          {journey.flow_name}
                                        </span>
                                        <span className="text-xs text-gray-400">
                                          {journeyTime}
                                        </span>
                                      </div>
                                      <p className="text-xs text-gray-500">
                                        {journey.message_count} {journey.message_count === 1 ? 'message' : 'messages'}
                                      </p>
                                    </div>
                                    
                                    <ArrowLeft className="h-4 w-4 text-gray-300 rotate-180 opacity-0 group-hover:opacity-100 transition-opacity" />
                                  </div>
                                );
                              })}
                              {hasMore && (
                                <button
                                  className="w-full py-2.5 text-sm text-purple-600 hover:text-purple-800 hover:bg-purple-50 transition-colors font-medium"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setJourneyVisibleCount(prev => ({
                                      ...prev,
                                      [sessionKey]: visibleCount + 10
                                    }));
                                  }}
                                >
                                  View more ({conversation.journeys.length - visibleCount} remaining)
                                </button>
                              )}
                            </div>
                            );
                          })()}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
          )
        )}

        {currentPage === "leads" && (
          <Card className="shadow-lg border-0 rounded-xl overflow-hidden">
            <CardHeader className="flex flex-row items-center justify-between pb-4 bg-gradient-to-r from-slate-50 to-white border-b">
              <div className="space-y-1">
                <div className="flex items-center gap-3">
                  <CardTitle className="text-xl font-semibold tracking-tight">WhatsApp Leads</CardTitle>
                  {leadsData?.total !== undefined && (
                    <Badge variant="secondary" className="rounded-full px-2.5 py-0.5 text-xs font-medium bg-emerald-100 text-emerald-700 border-0">
                      {leadsData.total} {leadsData.total === 1 ? 'lead' : 'leads'}
                    </Badge>
                  )}
                </div>
                <CardDescription className="text-sm text-muted-foreground">
                  Leads captured from WhatsApp messages with AI-extracted information
                </CardDescription>
              </div>
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      size="icon"
                      className="rounded-full h-9 w-9 border-slate-200 hover:bg-slate-100 transition-colors"
                      onClick={() => setLocation("/admin/whatsapp-lead-capture-settings")}
                    >
                      <Settings className="h-4 w-4 text-slate-500" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>Lead Capture Settings</p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </CardHeader>
            <CardContent className="p-0">
              {leadsLoading ? (
                <div className="flex flex-col items-center justify-center py-16">
                  <Loader2 className="h-8 w-8 animate-spin text-emerald-500 mb-3" />
                  <p className="text-sm text-muted-foreground">Loading leads...</p>
                </div>
              ) : !leadsData?.leads.length ? (
                <div className="flex flex-col items-center justify-center py-20 px-4">
                  <div className="rounded-full bg-slate-100 p-5 mb-5">
                    <Inbox className="h-10 w-10 text-slate-400" />
                  </div>
                  <h3 className="text-base font-semibold text-slate-700 mb-1">No leads yet</h3>
                  <p className="text-sm text-muted-foreground text-center max-w-sm">
                    When customers send messages via WhatsApp, their information will be captured and displayed here.
                  </p>
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-slate-50/80 hover:bg-slate-50/80 border-b">
                          <TableHead className="text-xs font-semibold uppercase tracking-wider text-slate-500 py-3 pl-6">Received</TableHead>
                          <TableHead className="text-xs font-semibold uppercase tracking-wider text-slate-500 py-3">Sender</TableHead>
                          {displayedLeadFields.map((field: LeadField) => (
                            <TableHead key={field.id} className="text-xs font-semibold uppercase tracking-wider text-slate-500 py-3">
                              {field.fieldLabel} <span className="text-[10px] font-normal normal-case tracking-normal text-slate-400">(AI Extracted)</span>
                            </TableHead>
                          ))}
                          <TableHead className="text-xs font-semibold uppercase tracking-wider text-slate-500 py-3 pr-6 text-right">Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {leadsData.leads.map((lead) => (
                          <TableRow
                            key={lead.id}
                            className="cursor-pointer group hover:bg-slate-50/60 transition-colors border-b last:border-0"
                            onClick={() => handleViewLead(lead)}
                          >
                            <TableCell className="py-4 pl-6">
                              <div className="flex items-center gap-2">
                                <Clock className="h-3.5 w-3.5 text-slate-400 flex-shrink-0" />
                                <div>
                                  <div className="text-sm font-medium text-slate-700">
                                    {format(parseUTCDate(lead.receivedAt), "h:mm a")}
                                  </div>
                                  <div className="text-xs text-slate-400 mt-0.5">
                                    {format(parseUTCDate(lead.receivedAt), "MMM d, yyyy")}
                                  </div>
                                </div>
                              </div>
                            </TableCell>
                            <TableCell className="py-4">
                              <div className="min-w-0">
                                <div className="text-sm font-medium text-slate-800 truncate">
                                  {lead.senderName || "Unknown"}
                                </div>
                                <div className="flex items-center gap-1.5 text-xs text-slate-400 mt-0.5">
                                  <Phone className="h-3 w-3 text-slate-400" />
                                  <span>{lead.senderPhone || "—"}</span>
                                </div>
                              </div>
                            </TableCell>
                            {displayedLeadFields.map((field: LeadField) => {
                              const value = getLeadFieldValue(lead, field.fieldKey);
                              return (
                                <TableCell key={field.id} className="py-4">
                                  <div className="text-sm text-slate-700 truncate max-w-[200px]">
                                    {value || <span className="text-slate-400 italic">—</span>}
                                  </div>
                                </TableCell>
                              );
                            })}
                            <TableCell className="py-4 pr-6">
                              <div className="flex items-center justify-end gap-1">
                                {hasDocuments(lead) && (
                                  <TooltipProvider>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <Button
                                          variant="ghost"
                                          size="icon"
                                          className="h-8 w-8 rounded-full hover:bg-blue-50"
                                          onClick={async (e) => {
                                            e.stopPropagation();
                                            setDocumentsDialogLead(lead);
                                            try {
                                              const resp = await fetch(`/api/whatsapp/leads/${lead.id}`, { credentials: "include" });
                                              if (resp.ok) {
                                                const data = await resp.json();
                                                setDocumentsDialogAttachments(data.attachments || []);
                                              }
                                            } catch { setDocumentsDialogAttachments([]); }
                                          }}
                                        >
                                          <FileText className="h-4 w-4 text-blue-500" />
                                        </Button>
                                      </TooltipTrigger>
                                      <TooltipContent><p>View Documents</p></TooltipContent>
                                    </Tooltip>
                                  </TooltipProvider>
                                )}
                                <TooltipProvider>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-8 w-8 rounded-full hover:bg-red-50"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setLeadToDelete(lead);
                                        }}
                                      >
                                        <Trash2 className="h-4 w-4 text-red-400" />
                                      </Button>
                                    </TooltipTrigger>
                                    <TooltipContent><p>Delete Lead</p></TooltipContent>
                                  </Tooltip>
                                </TooltipProvider>
                              </div>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>

                  {leadsData.total > leadsPerPage && (
                    <div className="flex items-center justify-between px-6 py-4 border-t bg-slate-50/50">
                      <p className="text-sm text-slate-500">
                        Showing <span className="font-medium text-slate-700">{((leadsPage - 1) * leadsPerPage) + 1}</span> to <span className="font-medium text-slate-700">{Math.min(leadsPage * leadsPerPage, leadsData.total)}</span> of <span className="font-medium text-slate-700">{leadsData.total}</span> leads
                      </p>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 px-3 rounded-lg text-slate-600 hover:text-slate-800 hover:bg-slate-200/60 disabled:opacity-40"
                          onClick={() => setLeadsPage(p => Math.max(1, p - 1))}
                          disabled={leadsPage === 1}
                        >
                          <ChevronLeft className="h-4 w-4 mr-1" />
                          Previous
                        </Button>
                        <div className="flex items-center gap-0.5 mx-2">
                          {Array.from({ length: Math.min(Math.ceil(leadsData.total / leadsPerPage), 5) }, (_, i) => {
                            const totalPages = Math.ceil(leadsData.total / leadsPerPage);
                            let pageNum: number;
                            if (totalPages <= 5) {
                              pageNum = i + 1;
                            } else if (leadsPage <= 3) {
                              pageNum = i + 1;
                            } else if (leadsPage >= totalPages - 2) {
                              pageNum = totalPages - 4 + i;
                            } else {
                              pageNum = leadsPage - 2 + i;
                            }
                            return (
                              <Button
                                key={pageNum}
                                variant={pageNum === leadsPage ? "default" : "ghost"}
                                size="sm"
                                className={`h-8 w-8 p-0 rounded-lg text-sm ${
                                  pageNum === leadsPage
                                    ? "bg-slate-800 text-white hover:bg-slate-700 shadow-sm"
                                    : "text-slate-600 hover:bg-slate-200/60"
                                }`}
                                onClick={() => setLeadsPage(pageNum)}
                              >
                                {pageNum}
                              </Button>
                            );
                          })}
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 px-3 rounded-lg text-slate-600 hover:text-slate-800 hover:bg-slate-200/60 disabled:opacity-40"
                          onClick={() => setLeadsPage(p => p + 1)}
                          disabled={leadsPage >= Math.ceil(leadsData.total / leadsPerPage)}
                        >
                          Next
                          <ChevronRight className="h-4 w-4 ml-1" />
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </CardContent>
          </Card>
        )}

        {currentPage === "lead-capture-settings" && (
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setLocation("/admin/whatsapp-leads")}
                >
                  <ArrowLeft className="h-4 w-4" />
                </Button>
                <div>
                  <CardTitle>WA Lead Capture Settings</CardTitle>
                  <CardDescription>
                    Configure which fields to extract from incoming WhatsApp messages. Enable or disable fields, and add custom fields for your business needs.
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="flex items-center justify-between p-4 border rounded-lg">
                <div className="space-y-0.5">
                  <Label className="text-base">Enable Lead Capture</Label>
                  <p className="text-sm text-gray-500">
                    Automatically create leads from extracted message data
                  </p>
                </div>
                <Switch
                  checked={leadCaptureEnabled}
                  onCheckedChange={(checked) => {
                    setLeadCaptureEnabled(checked);
                    updateSettingsMutation.mutate({ leadCaptureEnabled: checked });
                  }}
                />
              </div>

              {leadCaptureEnabled && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-lg font-medium">Lead Fields</h3>
                    <Button
                      size="sm"
                      onClick={() => setShowAddFieldDialog(true)}
                    >
                      <Plus className="h-4 w-4 mr-1" />
                      Add Custom Field
                    </Button>
                  </div>
                  
                  {leadFieldsLoading ? (
                    <div className="flex items-center justify-center py-8">
                      <Loader2 className="h-6 w-6 animate-spin" />
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {leadFieldsData?.fields.map((field) => (
                        <div key={field.id} className="flex items-center justify-between p-4 border rounded-lg">
                          <div className="flex items-center gap-4">
                            <Switch
                              checked={field.isEnabled}
                              onCheckedChange={(checked) => {
                                updateFieldMutation.mutate({ fieldId: field.id, isEnabled: checked });
                              }}
                            />
                            <div className="space-y-0.5">
                              <Label className="text-base">{field.fieldLabel}</Label>
                              <p className="text-xs text-gray-500">
                                Type: {field.fieldType} {field.isDefault && "(default field)"}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-center gap-3">
                            {!field.isDefault && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="text-red-500 hover:text-red-700 hover:bg-red-50"
                                onClick={() => deleteFieldMutation.mutate(field.id)}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

            </CardContent>
          </Card>
        )}

        <Dialog open={showAddFieldDialog} onOpenChange={setShowAddFieldDialog}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add Custom Field</DialogTitle>
              <DialogDescription>
                Create a new field to extract from WhatsApp messages. The AI will attempt to find this information in incoming messages.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label>Field Label</Label>
                <Input
                  placeholder="e.g., Course Name, Product Interest, Budget"
                  value={newFieldLabel}
                  onChange={(e) => setNewFieldLabel(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label>Field Type</Label>
                <select
                  className="w-full p-2 border rounded-md"
                  value={newFieldType}
                  onChange={(e) => setNewFieldType(e.target.value)}
                >
                  <option value="text">Text</option>
                  <option value="number">Number</option>
                  <option value="currency">Currency (₹)</option>
                  <option value="email">Email</option>
                  <option value="phone">Phone</option>
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-3">
              <Button variant="outline" onClick={() => setShowAddFieldDialog(false)}>
                Cancel
              </Button>
              <Button
                onClick={() => {
                  if (newFieldLabel.trim()) {
                    createFieldMutation.mutate({
                      fieldKey: newFieldLabel.toLowerCase().replace(/\s+/g, "_"),
                      fieldLabel: newFieldLabel.trim(),
                      fieldType: newFieldType,
                    });
                  }
                }}
                disabled={!newFieldLabel.trim() || createFieldMutation.isPending}
              >
                {createFieldMutation.isPending ? "Adding..." : "Add Field"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>

      <Dialog open={leadDetailOpen} onOpenChange={setLeadDetailOpen}>
        <DialogContent className="max-w-2xl max-h-[70vh] flex flex-col overflow-hidden">
          <DialogHeader className="flex-shrink-0">
            <DialogTitle className="flex items-center gap-2">
              <MessageCircle className="h-5 w-5 text-green-600" />
              Lead Details
            </DialogTitle>
            <DialogDescription asChild>
              <span className="block">
                {selectedLead && (
                  <span className="flex items-center gap-4">
                    <span>{format(parseUTCDate(selectedLead.receivedAt), "MMMM d, yyyy 'at' h:mm a")}</span>
                    <span className="text-xs font-mono bg-gray-100 px-2 py-0.5 rounded">
                      ID: {selectedLead.id.slice(0, 8)}
                    </span>
                  </span>
                )}
              </span>
            </DialogDescription>
          </DialogHeader>

          {leadDetailData?.lead && (() => {
            const lead = leadDetailData.lead;
            const ed = (lead.extractedData as Record<string, any>) || {};
            const allFields: Record<string, string> = {};
            const coreFields = new Set(['customer_name', 'customer_phone', 'phone', 'customer_email', 'loan_amount', 'loan_type', 'address', 'notes', 'bank_statement_password']);
            Object.entries(ed).forEach(([key, value]) => {
              if (!coreFields.has(key) && !key.startsWith('_') && value !== null && value !== undefined && value !== '') {
                allFields[key] = String(value);
              }
            });

            const personalKeys = new Set(['pan', 'aadhaar', 'date_of_birth', 'dob', 'occupation', 'gender', 'father_name', 'mother_name', 'marital_status', 'nationality', 'religion']);
            const loanKeys = new Set(['scheme_name', 'emi', 'tenure', 'interest_rate', 'loan_purpose', 'loan_status']);
            const bankKeys = new Set(['account_no', 'account_number', 'account_no.', 'ifsc_code', 'ifsc', 'bank_name', 'branch_name']);
            const addressKeys = new Set(['current_address', 'permanent_address', 'city', 'state', 'pincode', 'pin_code', 'district', 'landmark']);
            const businessKeys = new Set(['store_name', 'dealer_name', 'company_name', 'employer_name', 'business_name', 'designation', 'department', 'monthly_salary', 'annual_income', 'income']);

            const personalFields: [string, string][] = [];
            const loanFields: [string, string][] = [];
            const bankFields: [string, string][] = [];
            const addressFields: [string, string][] = [];
            const businessFields: [string, string][] = [];
            const otherFields: [string, string][] = [];

            Object.entries(allFields).forEach(([key, value]) => {
              const k = key.replace(/\.$/, '');
              if (personalKeys.has(k)) personalFields.push([key, value]);
              else if (loanKeys.has(k)) loanFields.push([key, value]);
              else if (bankKeys.has(k) || k.includes('account')) bankFields.push([key, value]);
              else if (addressKeys.has(k)) addressFields.push([key, value]);
              else if (businessKeys.has(k)) businessFields.push([key, value]);
              else otherFields.push([key, value]);
            });

            if (lead.customerName) personalFields.unshift(['customer_name', lead.customerName]);
            if (lead.customerPhone) personalFields.push(['phone', lead.customerPhone]);
            if (lead.customerEmail) personalFields.push(['email', lead.customerEmail]);

            if (lead.loanAmount) loanFields.unshift(['loan_amount', `₹${Number(lead.loanAmount).toLocaleString()}`]);
            if (lead.loanType) loanFields.push(['loan_type', lead.loanType]);

            if (lead.address) addressFields.unshift(['address', lead.address]);

            const renderSection = (title: string, fields: [string, string][], bgColor: string) => {
              if (fields.length === 0) return null;
              return (
                <div className="space-y-2">
                  <Label className="text-xs text-gray-500 font-semibold uppercase tracking-wide">{title}</Label>
                  <div className={`grid grid-cols-2 gap-3 p-3 ${bgColor} rounded-lg`}>
                    {fields.map(([key, value]) => (
                      <div key={key} className="space-y-0.5">
                        <span className="text-xs text-gray-500 capitalize">{key.replace(/_/g, ' ')}</span>
                        <p className="text-sm font-medium">{value}</p>
                      </div>
                    ))}
                  </div>
                </div>
              );
            };

            return (
              <div className="space-y-4 overflow-y-auto flex-1 pr-2">
                {renderSection("Personal Details", personalFields, "bg-slate-50")}
                {renderSection("Loan Details", loanFields, "bg-green-50")}
                {renderSection("Bank Details", bankFields, "bg-blue-50")}
                {renderSection("Address", addressFields, "bg-amber-50")}
                {renderSection("Business / Employment", businessFields, "bg-purple-50")}
                {renderSection("Other Details", otherFields, "bg-gray-50")}
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* View Documents Dialog */}
      <Dialog open={!!documentsDialogLead} onOpenChange={(open) => { if (!open) { setDocumentsDialogLead(null); setDocumentsDialogAttachments([]); } }}>
        <DialogContent className="max-w-lg max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileText className="h-5 w-5 text-blue-600" />
              Uploaded Documents
            </DialogTitle>
            {documentsDialogLead && (
              <p className="text-sm text-gray-500">
                {documentsDialogLead.customerName || documentsDialogLead.senderPhone}
              </p>
            )}
          </DialogHeader>
          {documentsDialogLead && (() => {
            const data = (documentsDialogLead.extractedData || {}) as Record<string, any>;
            const password = data.bank_statement_password as string | undefined;

            return (
              <div className="space-y-4">
                {documentsDialogAttachments.length === 0 && !password && (
                  <p className="text-sm text-gray-500 text-center py-4">No documents found.</p>
                )}

                {(() => {
                  const atts = documentsDialogAttachments;
                  const isBankDoc = (att: any) => {
                    const cap = (att.caption || '').toLowerCase();
                    return cap.includes('bank') || cap.includes('statement') || (att.fileType === 'document' && att.fileName?.toLowerCase().endsWith('.pdf'));
                  };
                  const grouped: Record<string, any[]> = {};
                  for (const att of atts) {
                    const category = att.documentCategory || att.caption || null;
                    const key = category ? category : '_extra';
                    if (!grouped[key]) grouped[key] = [];
                    grouped[key].push(att);
                  }

                  const categoryOrder = Object.keys(grouped).filter(k => k !== '_extra');
                  if (grouped['_extra']) categoryOrder.push('_extra');

                  const groupHasBankDoc = (catAtts: any[]) =>
                    catAtts.some(isBankDoc);

                  let passwordShownInGroup = false;

                  const renderAttachment = (att: any) => (
                    <div key={att.id} className="flex items-center justify-between p-3 text-sm">
                      <div className="flex items-center gap-2 min-w-0">
                        {att.fileType === "image" ? (
                          <Image className="h-4 w-4 text-gray-400 flex-shrink-0" />
                        ) : (
                          <FileText className="h-4 w-4 text-gray-400 flex-shrink-0" />
                        )}
                        <span className="truncate text-gray-600">{att.fileName || "Attachment"}</span>
                        <span className="text-xs text-gray-400 flex-shrink-0">
                          {att.fileSize ? `${(att.fileSize / 1024).toFixed(0)} KB` : ""}
                        </span>
                      </div>
                      {att.filePath && (
                        <a
                          href={att.filePath}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800 hover:underline flex-shrink-0 ml-2"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Download
                        </a>
                      )}
                    </div>
                  );

                  return atts.length > 0 ? (
                    <div className="space-y-3">
                      {categoryOrder.map((catKey) => {
                        const catAtts = grouped[catKey];
                        const label = catKey === '_extra' ? 'Extra' : catKey.replace(/_/g, ' ');
                        const labelCapitalized = label.charAt(0).toUpperCase() + label.slice(1);
                        const showPasswordHere = password && !passwordShownInGroup && groupHasBankDoc(catAtts);
                        if (showPasswordHere) passwordShownInGroup = true;

                        return (
                          <div key={catKey} className="border rounded-lg overflow-hidden">
                            <div className="bg-gray-100 px-3 py-1.5">
                              <span className="font-medium text-sm capitalize">{labelCapitalized}</span>
                            </div>
                            {catAtts.map((att: any) => (
                              <div key={att.id}>
                                {renderAttachment(att)}
                              </div>
                            ))}
                            {showPasswordHere && (
                              <div className="px-3 pb-3 pt-0">
                                <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
                                  <span className="text-xs text-amber-700 font-medium">Password:</span>
                                  <code className="text-sm bg-amber-100 px-1.5 py-0.5 rounded font-mono select-all">{password}</code>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {password && !passwordShownInGroup && (
                        <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                          <div className="flex items-center gap-2">
                            <span className="text-xs text-amber-700 font-medium">Bank Statement Password:</span>
                            <code className="text-sm bg-amber-100 px-1.5 py-0.5 rounded font-mono select-all">{password}</code>
                          </div>
                        </div>
                      )}
                    </div>
                  ) : null;
                })()}
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Delete Lead Confirmation */}
      <AlertDialog open={!!leadToDelete} onOpenChange={(open) => !open && setLeadToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Lead</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete this lead? This action cannot be undone.
              {leadToDelete && (
                <span className="block mt-2 p-2 bg-gray-50 rounded text-sm">
                  <span className="block"><strong>Customer:</strong> {leadToDelete.customerName || "Unknown"}</span>
                  <span className="block"><strong>From:</strong> {leadToDelete.senderPhone}</span>
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700"
              onClick={() => leadToDelete && deleteLeadMutation.mutate(leadToDelete.id)}
            >
              {deleteLeadMutation.isPending ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Conversation Confirmation */}
      <AlertDialog open={!!conversationToDelete} onOpenChange={(open) => !open && setConversationToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Session</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete this conversation session? All messages, leads, and attachments from this session will be permanently removed.
              {conversationToDelete && (
                <span className="block mt-2 p-2 bg-gray-50 rounded text-sm">
                  <span className="block"><strong>Contact:</strong> {conversationToDelete.sender_name || conversationToDelete.sender_phone}</span>
                  <span className="block"><strong>Phone:</strong> {conversationToDelete.sender_phone}</span>
                  <span className="block"><strong>Messages:</strong> {conversationToDelete.message_count}</span>
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700"
              onClick={() => conversationToDelete && deleteConversationMutation.mutate(conversationToDelete)}
            >
              {deleteConversationMutation.isPending ? "Deleting..." : "Delete Session"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

interface SortableStepItemProps {
  step: WhatsappFlowStep;
  index: number;
  onEdit: (step: WhatsappFlowStep) => void;
  onDelete: (step: WhatsappFlowStep) => void;
  onTogglePause: (step: WhatsappFlowStep) => void;
}

function SortableStepItem({ step, index, onEdit, onDelete, onTogglePause }: SortableStepItemProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: step.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : step.paused ? 0.5 : 1,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`flex items-start gap-3 p-3 rounded-lg w-full overflow-hidden ${step.paused ? 'bg-gray-100 border border-dashed border-gray-300' : 'bg-gray-50'}`}
    >
      <div className="flex-shrink-0">
        <button
          {...attributes}
          {...listeners}
          className="cursor-grab active:cursor-grabbing p-1 hover:bg-gray-200 rounded"
        >
          <GripVertical className="h-4 w-4 text-gray-400" />
        </button>
      </div>
      <div className={`flex-shrink-0 flex items-center justify-center w-6 h-6 rounded-full text-xs font-medium ${step.paused ? 'bg-gray-200 text-gray-400' : 'bg-purple-100 text-purple-700'}`}>
        {index + 1}
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <Badge variant="outline" className={step.paused ? 'opacity-50' : ''}>{step.type}</Badge>
          {step.paused && <Badge variant="secondary" className="text-xs bg-amber-100 text-amber-700">Paused</Badge>}
        </div>
        <p className={`text-sm break-words ${step.paused ? 'text-gray-400 line-through' : 'text-gray-600'}`}>{step.prompt}</p>
      </div>
      <div className="flex-shrink-0 flex items-center gap-1">
        <Button
          variant="ghost"
          size="icon"
          onClick={() => onTogglePause(step)}
          title={step.paused ? "Resume step" : "Pause step"}
        >
          {step.paused ? <Play className="h-4 w-4 text-green-600" /> : <Pause className="h-4 w-4 text-amber-500" />}
        </Button>
        <Button variant="ghost" size="icon" onClick={() => onEdit(step)}>
          <Edit className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => onDelete(step)}
        >
          <Trash2 className="h-4 w-4 text-red-500" />
        </Button>
      </div>
    </div>
  );
}

function FlowBuilderSection() {
  const { toast } = useToast();
  const [selectedFlow, setSelectedFlow] = useState<WhatsappFlow | null>(null);
  const [showNewFlowDialog, setShowNewFlowDialog] = useState(false);
  const [showEditFlowDialog, setShowEditFlowDialog] = useState(false);
  const [showStepDialog, setShowStepDialog] = useState(false);
  const [editingStep, setEditingStep] = useState<WhatsappFlowStep | null>(null);
  const [editingFlow, setEditingFlow] = useState<WhatsappFlow | null>(null);
  const [newFlowName, setNewFlowName] = useState("");
  const [newFlowDescription, setNewFlowDescription] = useState("");
  const [newFlowTriggerKeyword, setNewFlowTriggerKeyword] = useState("");
  const [newFlowSessionTimeout, setNewFlowSessionTimeout] = useState("30");
  const [newFlowCompletionMessage, setNewFlowCompletionMessage] = useState("Thank you! Your information has been recorded.");
  
  const [stepType, setStepType] = useState("text");
  const [stepPrompt, setStepPrompt] = useState("");
  const [stepButtons, setStepButtons] = useState<{ id: string; title: string; nextStep?: string }[]>([]);
  const [stepDropdownItems, setStepDropdownItems] = useState<{ id: string; title: string; nextStep?: string }[]>([]);
  const [stepDefaultNext, setStepDefaultNext] = useState("");
  const [stepSaveToField, setStepSaveToField] = useState("");
  const [stepRequiredFields, setStepRequiredFields] = useState<{ fieldKey: string; fieldLabel: string; isRequired: boolean }[]>([]);
  const [stepDocumentTypes, setStepDocumentTypes] = useState<{ docType: string; label: string; isMandatory: boolean }[]>([]);
  const [showDeleteFlowDialog, setShowDeleteFlowDialog] = useState(false);
  const [flowToDelete, setFlowToDelete] = useState<WhatsappFlow | null>(null);
  const [showFlowSettingsDialog, setShowFlowSettingsDialog] = useState(false);
  const [flowCooldownDays, setFlowCooldownDays] = useState(7);
  const [flowPhoneNumberLength, setFlowPhoneNumberLength] = useState(10);
  const [flowUpdateLeadEnabled, setFlowUpdateLeadEnabled] = useState(true);
  const [showDeleteStepDialog, setShowDeleteStepDialog] = useState(false);
  const [stepToDelete, setStepToDelete] = useState<WhatsappFlowStep | null>(null);

  const { data: flowsData, isLoading: flowsLoading, refetch: refetchFlows } = useQuery({
    queryKey: ["/api/whatsapp/flows"],
    queryFn: async () => {
      const res = await fetch("/api/whatsapp/flows", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch flows");
      return res.json() as Promise<{ flows: WhatsappFlow[] }>;
    },
  });

  const { data: leadFieldsForFlow } = useQuery({
    queryKey: ["/api/whatsapp/lead-fields"],
    queryFn: async () => {
      const res = await fetch("/api/whatsapp/lead-fields", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch lead fields");
      return res.json() as Promise<{ fields: LeadField[] }>;
    },
  });

  const { data: stepsData, refetch: refetchSteps } = useQuery({
    queryKey: ["/api/whatsapp/flows", selectedFlow?.id, "steps"],
    queryFn: async () => {
      if (!selectedFlow) return { steps: [] };
      const res = await fetch(`/api/whatsapp/flows/${selectedFlow.id}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch steps");
      return res.json() as Promise<{ steps: WhatsappFlowStep[] }>;
    },
    enabled: !!selectedFlow,
  });

  const { data: flowSettingsData } = useQuery({
    queryKey: ["/api/whatsapp/settings", "flow-settings"],
    queryFn: async () => {
      const res = await fetch("/api/whatsapp/settings", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch settings");
      return res.json() as Promise<{ settings: WhatsappSettings }>;
    },
  });

  useEffect(() => {
    if (flowSettingsData?.settings) {
      setFlowCooldownDays(flowSettingsData.settings.newApplicationCooldownDays ?? 7);
      setFlowPhoneNumberLength(flowSettingsData.settings.phoneNumberLength ?? 10);
      setFlowUpdateLeadEnabled(flowSettingsData.settings.updateLeadEnabled ?? true);
    }
  }, [flowSettingsData]);

  const saveFlowSettingsMutation = useMutation({
    mutationFn: async (data: Partial<WhatsappSettings>) => {
      const res = await fetch("/api/whatsapp/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(data),
      });
      if (!res.ok) throw new Error("Failed to save settings");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Settings saved" });
      setShowFlowSettingsDialog(false);
    },
  });

  const createFlowMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/whatsapp/flows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name: newFlowName, description: newFlowDescription, completionMessage: newFlowCompletionMessage || null }),
      });
      if (!res.ok) throw new Error("Failed to create flow");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Flow created" });
      refetchFlows();
      setShowNewFlowDialog(false);
      setNewFlowName("");
      setNewFlowDescription("");
      setNewFlowTriggerKeyword("");
      setNewFlowSessionTimeout("30");
      setNewFlowCompletionMessage("Thank you! Your information has been recorded.");
    },
  });
  
  const openEditFlowDialog = (flow: WhatsappFlow) => {
    setEditingFlow(flow);
    setNewFlowName(flow.name);
    setNewFlowDescription(flow.description || "");
    setNewFlowTriggerKeyword(flow.triggerKeyword || "");
    setNewFlowSessionTimeout(flow.sessionTimeout?.toString() || "30");
    setNewFlowCompletionMessage(flow.completionMessage || "Thank you! Your information has been recorded.");
    setShowEditFlowDialog(true);
  };
  
  const closeEditFlowDialog = () => {
    setShowEditFlowDialog(false);
    setEditingFlow(null);
    setNewFlowName("");
    setNewFlowDescription("");
    setNewFlowTriggerKeyword("");
    setNewFlowSessionTimeout("30");
    setNewFlowCompletionMessage("Thank you! Your information has been recorded.");
  };

  const updateFlowMutation = useMutation({
    mutationFn: async ({ flowId, updates }: { flowId: string; updates: Partial<WhatsappFlow> }) => {
      const res = await fetch(`/api/whatsapp/flows/${flowId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(updates),
      });
      if (!res.ok) throw new Error("Failed to update flow");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Flow updated" });
      refetchFlows();
    },
  });

  const deleteFlowMutation = useMutation({
    mutationFn: async (flowId: string) => {
      const res = await fetch(`/api/whatsapp/flows/${flowId}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to delete flow");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Flow deleted" });
      refetchFlows();
      setSelectedFlow(null);
    },
  });

  const createStepMutation = useMutation({
    mutationFn: async (stepData: any) => {
      const res = await fetch(`/api/whatsapp/flows/${selectedFlow?.id}/steps`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(stepData),
      });
      if (!res.ok) throw new Error("Failed to create step");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Step created" });
      refetchSteps();
      resetStepForm();
      setShowStepDialog(false);
    },
  });

  const updateStepMutation = useMutation({
    mutationFn: async ({ stepId, updates }: { stepId: string; updates: any }) => {
      const res = await fetch(`/api/whatsapp/flows/${selectedFlow?.id}/steps/${stepId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(updates),
      });
      if (!res.ok) throw new Error("Failed to update step");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Step updated" });
      refetchSteps();
      resetStepForm();
      setShowStepDialog(false);
      setEditingStep(null);
    },
  });

  const togglePauseMutation = useMutation({
    mutationFn: async (step: WhatsappFlowStep) => {
      const res = await fetch(`/api/whatsapp/flows/${selectedFlow?.id}/steps/${step.id}/toggle-pause`, {
        method: "PATCH",
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to toggle step pause");
      return res.json();
    },
    onMutate: async (step: WhatsappFlowStep) => {
      const queryKey = ["/api/whatsapp/flows", selectedFlow?.id, "steps"];
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData(queryKey);
      queryClient.setQueryData(queryKey, (old: any) => {
        if (!old?.steps) return old;
        return {
          ...old,
          steps: old.steps.map((s: WhatsappFlowStep) =>
            s.id === step.id ? { ...s, paused: !s.paused } : s
          ),
        };
      });
      return { previous };
    },
    onError: (_err, _step, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["/api/whatsapp/flows", selectedFlow?.id, "steps"], context.previous);
      }
      toast({ title: "Error", description: "Failed to update step", variant: "destructive" });
    },
    onSuccess: (data, step) => {
      const isPaused = data.step?.paused;
      const queryKey = ["/api/whatsapp/flows", selectedFlow?.id, "steps"];
      if (data.step) {
        queryClient.setQueryData(queryKey, (old: any) => {
          if (!old?.steps) return old;
          return {
            ...old,
            steps: old.steps.map((s: WhatsappFlowStep) =>
              s.id === step.id ? { ...s, ...data.step } : s
            ),
          };
        });
      }
      toast({ title: isPaused ? "Step paused" : "Step resumed", description: isPaused ? "This step will be skipped during the flow" : "This step is now active again" });
    },
  });

  const deleteStepMutation = useMutation({
    mutationFn: async (stepId: string) => {
      const res = await fetch(`/api/whatsapp/flows/${selectedFlow?.id}/steps/${stepId}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to delete step");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Step deleted" });
      refetchSteps();
    },
  });

  const reorderStepsMutation = useMutation({
    mutationFn: async (stepIds: string[]) => {
      const res = await fetch(`/api/whatsapp/flows/${selectedFlow?.id}/steps/reorder`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ stepIds }),
      });
      if (!res.ok) throw new Error("Failed to reorder steps");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Steps reordered" });
      refetchSteps();
    },
  });

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;

    if (over && active.id !== over.id) {
      const steps = stepsData?.steps || [];
      const oldIndex = steps.findIndex((s) => s.id === active.id);
      const newIndex = steps.findIndex((s) => s.id === over.id);

      if (oldIndex !== -1 && newIndex !== -1) {
        const newOrder = arrayMove(steps, oldIndex, newIndex);
        const stepIds = newOrder.map((s) => s.id);
        reorderStepsMutation.mutate(stepIds);
      }
    }
  };

  const resetStepForm = () => {
    setStepType("text");
    setStepPrompt("");
    setStepButtons([]);
    setStepDropdownItems([]);
    setStepDefaultNext("");
    setStepSaveToField("");
    setStepRequiredFields([]);
    setStepDocumentTypes([]);
  };

  const openStepDialog = (step?: WhatsappFlowStep) => {
    if (step) {
      setEditingStep(step);
      setStepType(step.type);
      setStepPrompt(step.prompt);
      const buttons = step.options?.buttons || [];
      const dropdownItems = step.options?.dropdownItems || [];
      const nextMapping = step.nextStepMapping || {};
      setStepButtons(buttons.map(btn => ({ ...btn, nextStep: nextMapping[btn.id] || "" })));
      setStepDropdownItems(dropdownItems.map(item => ({ ...item, nextStep: nextMapping[item.id] || "" })));
      setStepDefaultNext(step.defaultNextStep || "");
      setStepSaveToField(step.saveToField || "");
      // Load selected fields from step options (with required flag)
      const selectedFields = step.options?.selectedFields || [];
      if (selectedFields.length > 0) {
        // Ensure all fields have labels (resolve from leadFieldsForFlow if missing)
        const resolvedFields = selectedFields.map(sf => {
          if (sf.fieldLabel) return sf;
          const leadField = leadFieldsForFlow?.fields.find((f: LeadField) => f.fieldKey === sf.fieldKey);
          return { ...sf, fieldLabel: leadField?.fieldLabel || sf.fieldKey };
        });
        setStepRequiredFields(resolvedFields);
      } else {
        // Fallback: load requiredFields as all required
        const requiredFields = step.options?.requiredFields || [];
        setStepRequiredFields(requiredFields.map((fieldKey: string) => {
          const leadField = leadFieldsForFlow?.fields.find((f: LeadField) => f.fieldKey === fieldKey);
          return { fieldKey, fieldLabel: leadField?.fieldLabel || fieldKey, isRequired: true };
        }));
      }
      // Load document types for upload steps
      const documentTypes = step.options?.documentTypes || [];
      setStepDocumentTypes(documentTypes);
    } else {
      resetStepForm();
      setEditingStep(null);
    }
    setShowStepDialog(true);
  };

  const generateStepKey = () => {
    if (editingStep) {
      return editingStep.stepKey;
    }
    const steps = stepsData?.steps || [];
    // Use simple sequential numbering based on current step count
    return String(steps.length + 1);
  };

  const getAvailableSteps = (excludeCurrentStep = false) => {
    const steps = stepsData?.steps || [];
    const currentStepKey = editingStep?.stepKey;
    const filteredSteps = excludeCurrentStep && currentStepKey 
      ? steps.filter(s => s.stepKey !== currentStepKey)
      : steps;
    const options = filteredSteps.map((s, idx) => ({ 
      value: s.stepKey, 
      label: `Step ${s.stepKey}` 
    }));
    options.push({ value: "end", label: "End Flow" });
    return options;
  };

  const handleSaveStep = () => {
    const stepKey = editingStep?.stepKey || generateStepKey();
    const nextStepMapping: Record<string, string> = {};
    stepButtons.forEach(btn => {
      if (btn.nextStep) {
        nextStepMapping[btn.id] = btn.nextStep;
      }
    });
    stepDropdownItems.forEach(item => {
      if (item.nextStep) {
        nextStepMapping[item.id] = item.nextStep;
      }
    });

    let options: any = null;
    if (stepType === "buttons" && stepButtons.length > 0) {
      options = { buttons: stepButtons.map(b => ({ id: b.id, title: b.title })) };
    } else if (stepType === "dropdown" && stepDropdownItems.length > 0) {
      options = { dropdownItems: stepDropdownItems.map(d => ({ id: d.id, title: d.title })) };
    }
    
    // Add requiredFields for input/text steps that have selected fields
    if ((stepType === "input" || stepType === "text") && stepRequiredFields.length > 0) {
      const requiredFieldKeys = stepRequiredFields
        .filter(f => f.isRequired)
        .map(f => f.fieldKey);
      if (requiredFieldKeys.length > 0) {
        options = options || {};
        options.requiredFields = requiredFieldKeys;
      }
      // Also store all selected fields (for display purposes)
      const allSelectedFields = stepRequiredFields.map(f => f.fieldKey);
      if (allSelectedFields.length > 0) {
        options = options || {};
        options.selectedFields = stepRequiredFields;
      }
    }
    
    // Add documentTypes for upload steps
    if (stepType === "upload" && stepDocumentTypes.length > 0) {
      options = options || {};
      options.documentTypes = stepDocumentTypes;
    }

    const stepData = {
      stepKey,
      stepOrder: editingStep ? (stepsData?.steps?.findIndex(s => s.id === editingStep.id) || 0) : (stepsData?.steps?.length || 0),
      type: stepType,
      prompt: stepPrompt,
      options,
      nextStepMapping: Object.keys(nextStepMapping).length > 0 ? nextStepMapping : null,
      defaultNextStep: stepDefaultNext || null,
      saveToField: stepSaveToField || null,
    };

    if (editingStep) {
      updateStepMutation.mutate({ stepId: editingStep.id, updates: stepData });
    } else {
      createStepMutation.mutate(stepData);
    }
  };

  const addButton = () => {
    if (stepButtons.length < 3) {
      setStepButtons([...stepButtons, { id: `btn_${stepButtons.length + 1}`, title: "", nextStep: "" }]);
    }
  };

  const updateButton = (index: number, field: "id" | "title" | "nextStep", value: string) => {
    const updated = [...stepButtons];
    updated[index] = { ...updated[index], [field]: value };
    setStepButtons(updated);
  };

  const removeButton = (index: number) => {
    setStepButtons(stepButtons.filter((_, i) => i !== index));
  };

  const addDropdownItem = () => {
    if (stepDropdownItems.length < 10) {
      setStepDropdownItems([...stepDropdownItems, { id: `item_${stepDropdownItems.length + 1}`, title: "", nextStep: "" }]);
    }
  };

  const updateDropdownItem = (index: number, field: "id" | "title" | "nextStep", value: string) => {
    const updated = [...stepDropdownItems];
    updated[index] = { ...updated[index], [field]: value };
    setStepDropdownItems(updated);
  };

  const removeDropdownItem = (index: number) => {
    setStepDropdownItems(stepDropdownItems.filter((_, i) => i !== index));
  };

  const availableSteps = getAvailableSteps(true);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <GitBranch className="h-5 w-5 text-purple-600" />
            <CardTitle>Conversation Flows</CardTitle>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => setShowFlowSettingsDialog(true)}>
              <Settings className="h-4 w-4" />
            </Button>
            <Button size="sm" onClick={() => setShowNewFlowDialog(true)}>
              <Plus className="h-4 w-4 mr-1" /> New Flow
            </Button>
          </div>
        </div>
        <CardDescription>
          Create structured conversation flows with buttons and dropdown menus for guided lead capture
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {flowsLoading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
          </div>
        ) : flowsData?.flows?.length === 0 ? (
          <div className="text-center py-8 text-gray-500">
            No flows created yet. Create your first conversation flow to guide WhatsApp interactions.
          </div>
        ) : (
          <div className="space-y-3">
            {flowsData?.flows?.map((flow) => (
              <div
                key={flow.id}
                className={`p-4 border rounded-lg cursor-pointer transition-colors ${
                  selectedFlow?.id === flow.id ? "border-purple-500 bg-purple-50" : "hover:border-gray-300"
                }`}
                onClick={() => setSelectedFlow(selectedFlow?.id === flow.id ? null : flow)}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className={`p-2 rounded-full ${flow.isActive === "true" ? "bg-green-100" : "bg-gray-100"}`}>
                      {flow.isActive === "true" ? (
                        <Play className="h-4 w-4 text-green-600" />
                      ) : (
                        <Pause className="h-4 w-4 text-gray-400" />
                      )}
                    </div>
                    <div>
                      <h4 className="font-medium">{flow.name}</h4>
                      {flow.description && <p className="text-sm text-gray-500">{flow.description}</p>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={flow.isActive === "true"}
                      onCheckedChange={(checked) =>
                        updateFlowMutation.mutate({
                          flowId: flow.id,
                          updates: { isActive: checked ? "true" : "false" },
                        })
                      }
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={(e) => {
                        e.stopPropagation();
                        openEditFlowDialog(flow);
                      }}
                    >
                      <Edit className="h-4 w-4 text-gray-500" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={(e) => {
                        e.stopPropagation();
                        setFlowToDelete(flow);
                        setShowDeleteFlowDialog(true);
                      }}
                    >
                      <Trash2 className="h-4 w-4 text-red-500" />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {selectedFlow && (
          <div className="mt-6 pt-6 border-t">
            <div className="flex items-center justify-between mb-4">
              <h4 className="font-semibold">Steps for: {selectedFlow.name}</h4>
              <Button size="sm" onClick={() => openStepDialog()}>
                <Plus className="h-4 w-4 mr-1" /> Add Step
              </Button>
            </div>
            
            {stepsData?.steps?.length === 0 ? (
              <p className="text-gray-500 text-sm">No steps yet. Add your first step to define the conversation flow.</p>
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={handleDragEnd}
              >
                <SortableContext
                  items={stepsData?.steps?.map((s) => s.id) || []}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="space-y-2">
                    {stepsData?.steps?.map((step, index) => (
                      <SortableStepItem
                        key={step.id}
                        step={step}
                        index={index}
                        onEdit={openStepDialog}
                        onDelete={(s) => {
                          setStepToDelete(s);
                          setShowDeleteStepDialog(true);
                        }}
                        onTogglePause={(s) => togglePauseMutation.mutate(s)}
                      />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            )}
          </div>
        )}
      </CardContent>

      <Dialog open={showFlowSettingsDialog} onOpenChange={setShowFlowSettingsDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Flow Settings</DialogTitle>
            <DialogDescription>
              Configure global settings for conversation flows
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-5 py-2">
            <div className="flex items-center justify-between">
              <div>
                <Label>Enable Update Lead Options</Label>
                <p className="text-sm text-gray-500">
                  Show "Add Documents" and "Update Details" options when a duplicate phone number is detected
                </p>
              </div>
              <Switch
                checked={flowUpdateLeadEnabled}
                onCheckedChange={setFlowUpdateLeadEnabled}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="flowCooldownDays">New Application Cooldown (Days)</Label>
              <Input
                id="flowCooldownDays"
                type="number"
                min={0}
                value={flowCooldownDays}
                onChange={(e) => setFlowCooldownDays(parseInt(e.target.value) || 0)}
              />
              <p className="text-sm text-gray-500">
                Minimum days before a new application can be started for the same phone number. Set to 0 to allow immediately.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="flowPhoneNumberLength">Phone Number Length</Label>
              <Input
                id="flowPhoneNumberLength"
                type="number"
                min={1}
                max={20}
                value={flowPhoneNumberLength}
                onChange={(e) => setFlowPhoneNumberLength(parseInt(e.target.value) || 10)}
              />
              <p className="text-sm text-gray-500">
                Expected number of digits in a valid phone number (default: 10). Numbers with country code prefix will be auto-trimmed.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowFlowSettingsDialog(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => saveFlowSettingsMutation.mutate({ newApplicationCooldownDays: flowCooldownDays, phoneNumberLength: flowPhoneNumberLength, updateLeadEnabled: flowUpdateLeadEnabled })}
              disabled={saveFlowSettingsMutation.isPending}
            >
              {saveFlowSettingsMutation.isPending ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showNewFlowDialog} onOpenChange={setShowNewFlowDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create New Flow</DialogTitle>
            <DialogDescription>Define a new conversation flow for WhatsApp</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>Flow Name</Label>
              <Input
                value={newFlowName}
                onChange={(e) => setNewFlowName(e.target.value)}
                placeholder="e.g., Lead Capture Flow"
              />
            </div>
            <div>
              <Label>Description (optional)</Label>
              <Textarea
                value={newFlowDescription}
                onChange={(e) => setNewFlowDescription(e.target.value)}
                placeholder="Describe what this flow does"
              />
            </div>
            <div>
              <Label>Completion Message</Label>
              <Input
                value={newFlowCompletionMessage}
                onChange={(e) => setNewFlowCompletionMessage(e.target.value)}
                placeholder="Thank you! Your information has been recorded."
              />
              <p className="text-xs text-muted-foreground mt-1">Message sent when the flow is completed</p>
            </div>
            <Button onClick={() => createFlowMutation.mutate()} disabled={!newFlowName}>
              Create Flow
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog open={showDeleteFlowDialog} onOpenChange={setShowDeleteFlowDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Flow</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete "{flowToDelete?.name}"? This action cannot be undone and will remove all steps associated with this flow.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setFlowToDelete(null)}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700"
              onClick={() => {
                if (flowToDelete) {
                  deleteFlowMutation.mutate(flowToDelete.id);
                }
                setShowDeleteFlowDialog(false);
                setFlowToDelete(null);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={showDeleteStepDialog} onOpenChange={setShowDeleteStepDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Step</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete "{stepToDelete?.stepKey}"? This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setStepToDelete(null)}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700"
              onClick={() => {
                if (stepToDelete) {
                  deleteStepMutation.mutate(stepToDelete.id);
                }
                setShowDeleteStepDialog(false);
                setStepToDelete(null);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={showEditFlowDialog} onOpenChange={(open) => !open && closeEditFlowDialog()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit Flow Settings</DialogTitle>
            <DialogDescription>Configure how this flow is triggered and behaves</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>Flow Name</Label>
              <Input
                value={newFlowName}
                onChange={(e) => setNewFlowName(e.target.value)}
                placeholder="e.g., Lead Capture Flow"
              />
            </div>
            <div>
              <Label>Description (optional)</Label>
              <Textarea
                value={newFlowDescription}
                onChange={(e) => setNewFlowDescription(e.target.value)}
                placeholder="Describe what this flow does"
              />
            </div>
            <div>
              <div className="flex items-center gap-2 mb-1">
                <Label>Trigger Keyword (optional)</Label>
                <div className="group relative">
                  <Info className="h-4 w-4 text-gray-400 cursor-help" />
                  <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-56 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                    If set, the flow only starts when user sends this exact keyword. Leave empty to start immediately on any message.
                  </div>
                </div>
              </div>
              <Input
                value={newFlowTriggerKeyword}
                onChange={(e) => setNewFlowTriggerKeyword(e.target.value)}
                placeholder="e.g., start, help, menu (leave empty to auto-start)"
              />
            </div>
            <div>
              <div className="flex items-center gap-2 mb-1">
                <Label>Session Timeout (minutes)</Label>
                <div className="group relative">
                  <Info className="h-4 w-4 text-gray-400 cursor-help" />
                  <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-56 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                    After this many minutes of inactivity, the flow resets. User can start fresh with their next message.
                  </div>
                </div>
              </div>
              <Input
                type="number"
                min="1"
                max="1440"
                value={newFlowSessionTimeout}
                onChange={(e) => setNewFlowSessionTimeout(e.target.value)}
                placeholder="30"
              />
            </div>
            <div>
              <div className="flex items-center gap-2 mb-1">
                <label className="text-sm font-medium">Completion Message</label>
              </div>
              <Input
                value={newFlowCompletionMessage}
                onChange={(e) => setNewFlowCompletionMessage(e.target.value)}
                placeholder="Thank you! Your information has been recorded."
              />
              <p className="text-xs text-muted-foreground mt-1">Message sent when the flow is completed</p>
            </div>
            <Button 
              onClick={() => {
                if (editingFlow) {
                  updateFlowMutation.mutate({
                    flowId: editingFlow.id,
                    updates: {
                      name: newFlowName,
                      description: newFlowDescription || null,
                      triggerKeyword: newFlowTriggerKeyword || null,
                      sessionTimeout: parseInt(newFlowSessionTimeout) || 30,
                      completionMessage: newFlowCompletionMessage || null,
                    },
                  });
                  closeEditFlowDialog();
                }
              }} 
              disabled={!newFlowName}
            >
              Save Changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={showStepDialog} onOpenChange={setShowStepDialog}>
        <DialogContent className="max-w-2xl max-h-[85vh] flex flex-col">
          <DialogHeader>
            <DialogTitle>{editingStep ? "Edit Step" : "Add New Step"}</DialogTitle>
            <DialogDescription>
              {editingStep ? `Editing ${editingStep.stepKey}` : `This will be Step ${(stepsData?.steps?.length || 0) + 1}`}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 overflow-y-auto flex-1 pr-2">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <Label>Message Type</Label>
                <div className="group relative">
                  <Info className="h-4 w-4 text-gray-400 cursor-help" />
                  <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-56 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                    Text: Simple message. Buttons: Up to 3 options. Dropdown: Up to 10 list items. Input: Wait for reply. End: Finish flow.
                  </div>
                </div>
              </div>
              <Select value={stepType} onValueChange={setStepType}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="text">Text Message</SelectItem>
                  <SelectItem value="buttons">Buttons (max 3)</SelectItem>
                  <SelectItem value="dropdown">Dropdown (max 10)</SelectItem>
                  <SelectItem value="input">Wait for Input</SelectItem>
                  <SelectItem value="upload">Document Upload</SelectItem>
                  <SelectItem value="end">End Flow</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div>
              <div className="flex items-center gap-2 mb-1">
                <Label>Message</Label>
                <div className="group relative">
                  <Info className="h-4 w-4 text-gray-400 cursor-help" />
                  <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-48 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                    The message that will be sent to the user at this step.
                  </div>
                </div>
              </div>
              <Textarea
                value={stepPrompt}
                onChange={(e) => setStepPrompt(e.target.value)}
                placeholder="Enter the message to send"
                rows={3}
              />
            </div>

            {(stepType === "buttons" || stepType === "dropdown" || stepType === "input") && (
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <Label>Save Response to Lead Field</Label>
                  <div className="group relative">
                    <Info className="h-4 w-4 text-gray-400 cursor-help" />
                    <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-56 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                      Optionally save the user's response as lead data in the selected field.
                    </div>
                  </div>
                </div>
                <Select value={stepSaveToField || "__none__"} onValueChange={(v) => setStepSaveToField(v === "__none__" ? "" : v)}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder="Don't save response" />
                  </SelectTrigger>
                  <SelectContent className="max-h-48 overflow-y-auto min-w-[280px]">
                    <SelectItem value="__none__">Don't save response</SelectItem>
                    {leadFieldsForFlow?.fields
                      .filter((f: LeadField) => f.isEnabled)
                      .map((field: LeadField) => (
                        <SelectItem key={field.id} value={field.fieldKey}>{field.fieldLabel}</SelectItem>
                      ))
                    }
                  </SelectContent>
                </Select>
              </div>
            )}

            {(stepType === "input" || stepType === "text") && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Label>Collect Lead Fields</Label>
                  <div className="group relative">
                    <Info className="h-4 w-4 text-gray-400 cursor-help" />
                    <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-64 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                      Select fields to collect from the user. Required fields will be asked for until all are provided. The message will be appended with the field names.
                    </div>
                  </div>
                </div>
                
                <div className="border rounded-lg p-3 space-y-2 max-h-48 overflow-y-auto">
                  {leadFieldsForFlow?.fields
                    .filter((f: LeadField) => f.isEnabled)
                    .map((field: LeadField) => {
                      const isSelected = stepRequiredFields.some(rf => rf.fieldKey === field.fieldKey);
                      const isRequired = stepRequiredFields.find(rf => rf.fieldKey === field.fieldKey)?.isRequired ?? true;
                      
                      return (
                        <div key={field.id} className="flex items-center justify-between py-1.5 px-2 rounded hover:bg-gray-50">
                          <div className="flex items-center gap-3">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setStepRequiredFields([...stepRequiredFields, { fieldKey: field.fieldKey, fieldLabel: field.fieldLabel, isRequired: true }]);
                                } else {
                                  setStepRequiredFields(stepRequiredFields.filter(rf => rf.fieldKey !== field.fieldKey));
                                }
                              }}
                              className="h-4 w-4 rounded border-gray-300 text-purple-600 focus:ring-purple-500"
                            />
                            <span className="text-sm font-medium">{field.fieldLabel}</span>
                          </div>
                          
                          {isSelected && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setStepRequiredFields(stepRequiredFields.map(rf => 
                                    rf.fieldKey === field.fieldKey 
                                      ? { ...rf, isRequired: !rf.isRequired }
                                      : rf
                                  ));
                                }}
                                className={`text-xs px-2 py-0.5 rounded-full ${
                                  isRequired 
                                    ? 'bg-red-100 text-red-700 hover:bg-red-200' 
                                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                                }`}
                              >
                                {isRequired ? 'Required' : 'Optional'}
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })
                  }
                  {(!leadFieldsForFlow?.fields || leadFieldsForFlow.fields.filter((f: LeadField) => f.isEnabled).length === 0) && (
                    <p className="text-sm text-gray-500 text-center py-2">No lead fields configured. Add them in Settings.</p>
                  )}
                </div>
                
                {stepRequiredFields.length > 0 && (
                  <p className="text-xs text-gray-500">
                    {stepRequiredFields.filter(f => f.isRequired).length} required, {stepRequiredFields.filter(f => !f.isRequired).length} optional field(s) selected
                  </p>
                )}
              </div>
            )}

            {stepType === "upload" && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Label>Required Documents</Label>
                  <div className="group relative">
                    <Info className="h-4 w-4 text-gray-400 cursor-help" />
                    <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-64 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                      Select which documents users need to upload. AI will identify the document type from uploaded images.
                    </div>
                  </div>
                </div>
                
                <div className="border rounded-lg p-3 space-y-2">
                  {[
                    { docType: "aadhaar", label: "Aadhaar Card" },
                    { docType: "pan", label: "PAN Card" },
                    { docType: "bank_statement", label: "Bank Statement" },
                    { docType: "driving_license", label: "Driving License" },
                  ].map((doc) => {
                    const isSelected = stepDocumentTypes.some(d => d.docType === doc.docType);
                    const isMandatory = stepDocumentTypes.find(d => d.docType === doc.docType)?.isMandatory ?? true;
                    
                    return (
                      <div key={doc.docType} className="flex items-center justify-between py-1.5 px-2 rounded hover:bg-gray-50">
                        <div className="flex items-center gap-3">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setStepDocumentTypes([...stepDocumentTypes, { docType: doc.docType, label: doc.label, isMandatory: true }]);
                              } else {
                                setStepDocumentTypes(stepDocumentTypes.filter(d => d.docType !== doc.docType));
                              }
                            }}
                            className="h-4 w-4 rounded border-gray-300 text-purple-600 focus:ring-purple-500"
                          />
                          <span className="text-sm font-medium">{doc.label}</span>
                        </div>
                        
                        {isSelected && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setStepDocumentTypes(stepDocumentTypes.map(d => 
                                  d.docType === doc.docType 
                                    ? { ...d, isMandatory: !d.isMandatory }
                                    : d
                                ));
                              }}
                              className={`text-xs px-2 py-0.5 rounded-full ${
                                isMandatory 
                                  ? 'bg-red-100 text-red-700 hover:bg-red-200' 
                                  : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                              }`}
                            >
                              {isMandatory ? 'Mandatory' : 'Optional'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                
                {stepDocumentTypes.length > 0 && (
                  <p className="text-xs text-gray-500">
                    {stepDocumentTypes.filter(d => d.isMandatory).length} mandatory, {stepDocumentTypes.filter(d => !d.isMandatory).length} optional document(s) selected
                  </p>
                )}
              </div>
            )}

            {stepType === "buttons" && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Label>Buttons</Label>
                  <div className="group relative">
                    <Info className="h-4 w-4 text-gray-400 cursor-help" />
                    <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-56 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                      Add up to 3 buttons. Each button can lead to a different step, enabling branching conversations.
                    </div>
                  </div>
                </div>
                {stepButtons.map((btn, index) => (
                  <div key={index} className="p-3 bg-gray-50 rounded-lg space-y-2">
                    <div className="flex gap-2 items-center">
                      <Input
                        value={btn.title}
                        onChange={(e) => updateButton(index, "title", e.target.value)}
                        placeholder="Button text (e.g., Yes, No)"
                        className="flex-1"
                      />
                      <Button variant="ghost" size="icon" onClick={() => removeButton(index)}>
                        <Trash2 className="h-4 w-4 text-red-500" />
                      </Button>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-gray-500 whitespace-nowrap">Go to:</span>
                      <Select 
                        value={btn.nextStep || "__auto__"} 
                        onValueChange={(v) => updateButton(index, "nextStep", v === "__auto__" ? "" : v)}
                      >
                        <SelectTrigger className="flex-1">
                          <SelectValue placeholder="Select next step" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__auto__">Next step in order</SelectItem>
                          {availableSteps.map(opt => (
                            <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                ))}
                {stepButtons.length < 3 && (
                  <Button variant="outline" size="sm" onClick={addButton}>
                    <Plus className="h-4 w-4 mr-1" /> Add Button
                  </Button>
                )}
              </div>
            )}

            {stepType === "dropdown" && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Label>Dropdown Items</Label>
                  <div className="group relative">
                    <Info className="h-4 w-4 text-gray-400 cursor-help" />
                    <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-56 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                      Add up to 10 options. Each item can lead to a different step, enabling branching conversations.
                    </div>
                  </div>
                </div>
                {stepDropdownItems.map((item, index) => (
                  <div key={index} className="p-3 bg-gray-50 rounded-lg space-y-2">
                    <div className="flex gap-2 items-center">
                      <Input
                        value={item.title}
                        onChange={(e) => updateDropdownItem(index, "title", e.target.value)}
                        placeholder="Option text (e.g., Schedule Appointment)"
                        className="flex-1"
                      />
                      <Button variant="ghost" size="icon" onClick={() => removeDropdownItem(index)}>
                        <Trash2 className="h-4 w-4 text-red-500" />
                      </Button>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-gray-500 whitespace-nowrap">Go to:</span>
                      <Select 
                        value={item.nextStep || "__auto__"} 
                        onValueChange={(v) => updateDropdownItem(index, "nextStep", v === "__auto__" ? "" : v)}
                      >
                        <SelectTrigger className="flex-1">
                          <SelectValue placeholder="Select next step" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__auto__">Next step in order</SelectItem>
                          {availableSteps.map(opt => (
                            <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                ))}
                {stepDropdownItems.length < 10 && (
                  <Button variant="outline" size="sm" onClick={addDropdownItem}>
                    <Plus className="h-4 w-4 mr-1" /> Add Option
                  </Button>
                )}
              </div>
            )}

            {stepType !== "buttons" && stepType !== "dropdown" && stepType !== "end" && (
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <Label>Next Step</Label>
                  <div className="group relative">
                    <Info className="h-4 w-4 text-gray-400 cursor-help" />
                    <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block w-48 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-50">
                      Where to go after this step. Leave empty to go to the next step in order.
                    </div>
                  </div>
                </div>
                <Select value={stepDefaultNext || "__auto__"} onValueChange={(v) => setStepDefaultNext(v === "__auto__" ? "" : v)}>
                  <SelectTrigger>
                    <SelectValue placeholder="Next step in order" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__auto__">Next step in order</SelectItem>
                    {availableSteps.map(opt => (
                      <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

          </div>
          <div className="pt-4 border-t mt-4 flex-shrink-0">
            <Button onClick={handleSaveStep} disabled={!stepPrompt} className="w-full">
              {editingStep ? "Update Step" : "Add Step"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
