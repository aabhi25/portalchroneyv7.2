import { useState, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useRoute, useLocation } from "wouter";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar as CalendarComponent } from "@/components/ui/calendar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { format, startOfDay, endOfDay, subDays, startOfMonth, endOfMonth, subMonths } from "date-fns";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { 
  BarChart3, 
  MessageSquare, 
  Contact, 
  Calendar, 
  Building2,
  ArrowLeft,
  Download,
  Pencil
} from "lucide-react";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";

type DateFilterType = "today" | "yesterday" | "last7days" | "currentMonth" | "lastMonth" | "custom" | "lifetime";

interface DateRange {
  from: Date | undefined;
  to: Date | undefined;
}

interface GroupInsights {
  groupId: string;
  groupName: string;
  dateFrom?: string;
  dateTo?: string;
  totals: {
    leads: number;
    conversations: number;
    visitors: number;
    products: number;
    faqs: number;
  };
  accountBreakdown: {
    businessAccountId: string;
    businessName: string;
    leads: number;
    conversations: number;
    visitors: number;
    products: number;
    faqs: number;
  }[];
}

interface AccountGroup {
  id: string;
  name: string;
  ownerUserId: string;
  primaryHasFullAccess: boolean;
  createdAt: string;
  members: {
    businessAccountId: string;
    businessName: string;
    isPrimary: boolean;
  }[];
}

const dateFilterOptions: { value: DateFilterType; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "last7days", label: "Last 7 Days" },
  { value: "currentMonth", label: "Current Month" },
  { value: "lastMonth", label: "Last Month" },
  { value: "custom", label: "Custom Range" },
  { value: "lifetime", label: "Lifetime" },
];

function getDateRangeForFilter(filterType: DateFilterType): DateRange {
  const now = new Date();
  switch (filterType) {
    case "today":
      return { from: startOfDay(now), to: endOfDay(now) };
    case "yesterday":
      const yesterday = subDays(now, 1);
      return { from: startOfDay(yesterday), to: endOfDay(yesterday) };
    case "last7days":
      return { from: startOfDay(subDays(now, 6)), to: endOfDay(now) };
    case "currentMonth":
      return { from: startOfMonth(now), to: endOfDay(now) };
    case "lastMonth":
      const lastMonth = subMonths(now, 1);
      return { from: startOfMonth(lastMonth), to: endOfMonth(lastMonth) };
    case "lifetime":
    default:
      return { from: undefined, to: undefined };
  }
}

export default function GroupInsightsPage() {
  const [, setLocation] = useLocation();
  const [, params] = useRoute("/super-admin/account-groups/:groupId/insights");
  const groupId = params?.groupId;
  const { toast } = useToast();

  const [dateFilter, setDateFilter] = useState<DateFilterType>("today");
  const [customDateRange, setCustomDateRange] = useState<DateRange>({ from: undefined, to: undefined });
  const [isRenameDialogOpen, setIsRenameDialogOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");

  const effectiveDateRange = useMemo(() => {
    if (dateFilter === "custom") {
      return {
        from: customDateRange.from ? startOfDay(customDateRange.from) : undefined,
        to: customDateRange.to ? endOfDay(customDateRange.to) : undefined,
      };
    }
    return getDateRangeForFilter(dateFilter);
  }, [dateFilter, customDateRange]);

  const { data: groups = [] } = useQuery<AccountGroup[]>({
    queryKey: ["/api/super-admin/account-groups"],
    enabled: !!groupId,
  });
  
  const group = groups.find(g => g.id === groupId);
  const groupLoading = !groups.length;

  const renameGroupMutation = useMutation({
    mutationFn: async (name: string) => {
      return await apiRequest("PATCH", `/api/super-admin/account-groups/${groupId}`, { name });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/super-admin/account-groups"] });
      setIsRenameDialogOpen(false);
      setNewGroupName("");
      toast({
        title: "Group Renamed",
        description: "The group name has been updated successfully",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const { data: groupInsights, isLoading: insightsLoading } = useQuery<GroupInsights>({
    queryKey: [
      "/api/super-admin/account-groups",
      groupId,
      "insights",
      effectiveDateRange.from?.toISOString(),
      effectiveDateRange.to?.toISOString(),
    ],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (effectiveDateRange.from) {
        params.set("dateFrom", effectiveDateRange.from.toISOString());
      }
      if (effectiveDateRange.to) {
        params.set("dateTo", effectiveDateRange.to.toISOString());
      }
      const queryString = params.toString();
      const url = `/api/super-admin/account-groups/${groupId}/insights${queryString ? `?${queryString}` : ""}`;
      return apiRequest<GroupInsights>("GET", url);
    },
    enabled: !!groupId,
  });

  const downloadPDF = () => {
    if (!groupInsights || !group) return;

    const doc = new jsPDF();
    const pageWidth = doc.internal.pageSize.getWidth();
    
    doc.setFontSize(18);
    doc.text(`${group.name} - Insights`, pageWidth / 2, 20, { align: "center" });
    
    doc.setFontSize(11);
    doc.setTextColor(100);
    const dateRangeText = effectiveDateRange.from && effectiveDateRange.to
      ? `${format(effectiveDateRange.from, "MMM d, yyyy")} to ${format(effectiveDateRange.to, "MMM d, yyyy")}`
      : "All time";
    doc.text(`Report Period: ${dateRangeText}`, pageWidth / 2, 28, { align: "center" });
    doc.text(`Generated: ${format(new Date(), "MMM d, yyyy 'at' h:mm a")}`, pageWidth / 2, 34, { align: "center" });
    
    doc.setTextColor(0);
    doc.setFontSize(14);
    doc.text("Summary", 14, 48);
    
    doc.setFontSize(11);
    doc.text(`Total Leads: ${groupInsights.totals.leads}`, 14, 58);
    doc.text(`Total Conversations: ${groupInsights.totals.conversations}`, 14, 66);
    
    if (groupInsights.accountBreakdown.length > 0) {
      doc.setFontSize(14);
      doc.text("Breakdown by Account", 14, 82);
      
      const tableData = groupInsights.accountBreakdown.map(account => [
        account.businessName,
        account.leads.toString(),
        account.conversations.toString(),
      ]);
      
      autoTable(doc, {
        startY: 88,
        head: [["Account", "Leads", "Chats"]],
        body: tableData,
        styles: { fontSize: 10 },
        headStyles: { fillColor: [124, 58, 237] },
      });
    }
    
    const fileName = `${group.name.replace(/[^a-zA-Z0-9]/g, "_")}_insights_${format(new Date(), "yyyy-MM-dd")}.pdf`;
    doc.save(fileName);
  };

  if (!groupId) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-muted-foreground">Invalid group ID</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-40 flex h-14 items-center gap-4 border-b bg-background px-4 sm:px-6">
        <SidebarTrigger />
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setLocation("/super-admin/account-groups")}
          className="gap-2"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Groups
        </Button>
      </header>

      <main className="p-4 sm:p-6 space-y-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-lg bg-primary/10 flex items-center justify-center">
              <BarChart3 className="h-5 w-5 text-primary" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-2xl font-bold">
                  {groupLoading ? "Loading..." : group?.name} - Insights
                </h1>
                {group && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={() => {
                      setNewGroupName(group.name);
                      setIsRenameDialogOpen(true);
                    }}
                    title="Rename group"
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                )}
              </div>
              <p className="text-muted-foreground">
                Aggregated metrics across all {group?.members.length || 0} accounts in this group
              </p>
            </div>
          </div>
          {groupInsights && (
            <Button onClick={downloadPDF} variant="outline" className="gap-2">
              <Download className="h-4 w-4" />
              Download PDF
            </Button>
          )}
        </div>

        <div className="space-y-6">
          <div className="flex flex-wrap gap-2">
            {dateFilterOptions.map((option) => (
              <Button
                key={option.value}
                variant={dateFilter === option.value ? "default" : "outline"}
                size="sm"
                onClick={() => setDateFilter(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>

          {effectiveDateRange.from || effectiveDateRange.to ? (
            <div className="text-sm text-muted-foreground">
              Showing data from{" "}
              <span className="font-medium text-foreground">
                {effectiveDateRange.from ? format(effectiveDateRange.from, "MMM d, yyyy") : "beginning"}
              </span>
              {" to "}
              <span className="font-medium text-foreground">
                {effectiveDateRange.to ? format(effectiveDateRange.to, "MMM d, yyyy") : "now"}
              </span>
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">
              Showing all-time data
            </div>
          )}

          {dateFilter === "custom" && (
            <div className="flex items-center gap-2">
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm" className="w-[130px]">
                    <Calendar className="w-4 h-4 mr-2" />
                    {customDateRange.from ? format(customDateRange.from, "MMM d, yyyy") : "Start date"}
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0" align="start">
                  <CalendarComponent
                    mode="single"
                    selected={customDateRange.from}
                    onSelect={(date) => setCustomDateRange(prev => ({ ...prev, from: date }))}
                  />
                </PopoverContent>
              </Popover>
              <span className="text-muted-foreground">to</span>
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm" className="w-[130px]">
                    <Calendar className="w-4 h-4 mr-2" />
                    {customDateRange.to ? format(customDateRange.to, "MMM d, yyyy") : "End date"}
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0" align="start">
                  <CalendarComponent
                    mode="single"
                    selected={customDateRange.to}
                    onSelect={(date) => setCustomDateRange(prev => ({ ...prev, to: date }))}
                  />
                </PopoverContent>
              </Popover>
            </div>
          )}

          {insightsLoading ? (
            <div className="flex items-center justify-center py-12">
              <p className="text-muted-foreground">Loading insights...</p>
            </div>
          ) : groupInsights ? (
            <>
              <div className="grid grid-cols-2 gap-4">
                <Card>
                  <CardContent className="pt-6 text-center">
                    <div className="flex items-center justify-center gap-1.5 text-muted-foreground mb-2">
                      <Contact className="w-5 h-5 flex-shrink-0" />
                      <span className="text-sm font-medium">Leads</span>
                    </div>
                    <div className="text-3xl font-bold">{groupInsights.totals.leads}</div>
                  </CardContent>
                </Card>
                <Card>
                  <CardContent className="pt-6 text-center">
                    <div className="flex items-center justify-center gap-1.5 text-muted-foreground mb-2">
                      <MessageSquare className="w-5 h-5 flex-shrink-0" />
                      <span className="text-sm font-medium">Conversations</span>
                    </div>
                    <div className="text-3xl font-bold">{groupInsights.totals.conversations}</div>
                  </CardContent>
                </Card>
              </div>

              {groupInsights.accountBreakdown.length > 0 && (
                <Card>
                  <CardContent className="pt-6">
                    <h4 className="text-lg font-semibold mb-4">Breakdown by Account</h4>
                    <div className="border rounded-lg overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-muted/50">
                          <tr>
                            <th className="text-left p-3 font-medium whitespace-nowrap">Account</th>
                            <th className="text-center p-3 font-medium whitespace-nowrap">Leads</th>
                            <th className="text-center p-3 font-medium whitespace-nowrap">Chats</th>
                          </tr>
                        </thead>
                        <tbody>
                          {groupInsights.accountBreakdown.map((account) => (
                            <tr key={account.businessAccountId} className="border-t hover:bg-muted/30 transition-colors">
                              <td className="p-3">
                                <div className="flex items-center gap-2 whitespace-nowrap">
                                  <Building2 className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                                  <span>{account.businessName}</span>
                                </div>
                              </td>
                              <td className="text-center p-3 font-medium">{account.leads}</td>
                              <td className="text-center p-3 font-medium">{account.conversations}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </CardContent>
                </Card>
              )}
            </>
          ) : (
            <div className="flex items-center justify-center py-12">
              <p className="text-muted-foreground">No insights data available</p>
            </div>
          )}
        </div>
      </main>

      <Dialog open={isRenameDialogOpen} onOpenChange={setIsRenameDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename Group</DialogTitle>
            <DialogDescription>
              Enter a new name for this account group.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="groupName">Group Name</Label>
              <Input
                id="groupName"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder="Enter group name"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsRenameDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => renameGroupMutation.mutate(newGroupName)}
              disabled={!newGroupName.trim() || renameGroupMutation.isPending}
            >
              {renameGroupMutation.isPending ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
