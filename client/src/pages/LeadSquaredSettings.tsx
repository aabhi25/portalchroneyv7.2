import { useState, useEffect } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { Loader2, CheckCircle2, XCircle, ExternalLink, Eye, EyeOff, Plus, Trash2, Pencil } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

interface FieldMapping {
  id: string;
  leadsquaredField: string;
  sourceType: 'dynamic' | 'custom';
  sourceField: string | null;
  customValue: string | null;
  displayName: string;
  isEnabled: string;
  sortOrder: number;
}

const DYNAMIC_SOURCE_OPTIONS = [
  { value: 'lead.name', label: 'Lead Name' },
  { value: 'lead.email', label: 'Lead Email' },
  { value: 'lead.phone', label: 'Lead Phone' },
  { value: 'lead.whatsapp', label: 'Lead WhatsApp' },
  { value: 'lead.createdAt', label: 'Lead Created At' },
  { value: 'lead.sourceUrl', label: 'Lead Source URL (Page URL)' },
  { value: 'session.city', label: 'Visitor City' },
  { value: 'session.utmCampaign', label: 'UTM Campaign' },
  { value: 'session.utmSource', label: 'UTM Source' },
  { value: 'session.utmMedium', label: 'UTM Medium' },
  { value: 'session.pageUrl', label: 'Page URL' },
  { value: 'business.name', label: 'Business Name' },
  { value: 'business.website', label: 'Business Website URL' },
];

export default function LeadSquaredSettings() {
  const { toast } = useToast();
  const [loading, setLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<'success' | 'error' | null>(null);
  const [connectionMessage, setConnectionMessage] = useState<string>("");
  const [showSecretKey, setShowSecretKey] = useState(false);
  
  const [settings, setSettings] = useState({
    enabled: false,
    accessKey: "",
    secretKey: "",
    region: "india" as "india" | "us" | "other",
    customHost: "",
    hasCredentials: false,
  });
  const [secretKeyChanged, setSecretKeyChanged] = useState(false);
  
  // Field mappings state
  const [fieldMappings, setFieldMappings] = useState<FieldMapping[]>([]);
  const [loadingMappings, setLoadingMappings] = useState(false);
  const [showMappingDialog, setShowMappingDialog] = useState(false);
  const [editingMapping, setEditingMapping] = useState<FieldMapping | null>(null);
  const [savingMapping, setSavingMapping] = useState(false);
  const [deletingMappingId, setDeletingMappingId] = useState<string | null>(null);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [newMapping, setNewMapping] = useState({
    leadsquaredField: '',
    sourceType: 'dynamic' as 'dynamic' | 'custom',
    sourceField: '',
    customValue: '',
    displayName: '',
  });

  useEffect(() => {
    fetchSettings();
    fetchFieldMappings();
  }, []);

  const fetchFieldMappings = async () => {
    try {
      setLoadingMappings(true);
      const response = await fetch("/api/leadsquared/field-mappings", {
        credentials: "include",
      });
      if (response.ok) {
        const data = await response.json();
        setFieldMappings(data);
      }
    } catch (error) {
      console.error("Error fetching field mappings:", error);
    } finally {
      setLoadingMappings(false);
    }
  };

  const saveFieldMapping = async () => {
    if (!newMapping.leadsquaredField || !newMapping.displayName) {
      toast({
        title: "Missing Fields",
        description: "LeadSquared field name and display name are required",
        variant: "destructive",
      });
      return;
    }

    if (newMapping.sourceType === 'dynamic' && !newMapping.sourceField) {
      toast({
        title: "Missing Source",
        description: "Please select a data source for dynamic mapping",
        variant: "destructive",
      });
      return;
    }

    if (newMapping.sourceType === 'custom' && !newMapping.customValue) {
      toast({
        title: "Missing Value",
        description: "Please enter a custom value",
        variant: "destructive",
      });
      return;
    }

    try {
      setSavingMapping(true);
      const url = editingMapping 
        ? `/api/leadsquared/field-mappings/${editingMapping.id}`
        : "/api/leadsquared/field-mappings";
      const method = editingMapping ? "PUT" : "POST";

      const response = await fetch(url, {
        method,
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          leadsquaredField: newMapping.leadsquaredField,
          sourceType: newMapping.sourceType,
          sourceField: newMapping.sourceType === 'dynamic' ? newMapping.sourceField : null,
          customValue: newMapping.sourceType === 'custom' ? newMapping.customValue : null,
          displayName: newMapping.displayName,
        }),
      });

      if (!response.ok) {
        throw new Error("Failed to save field mapping");
      }

      toast({
        title: "Success",
        description: editingMapping ? "Field mapping updated" : "Field mapping added",
      });

      setShowMappingDialog(false);
      setEditingMapping(null);
      setNewMapping({
        leadsquaredField: '',
        sourceType: 'dynamic',
        sourceField: '',
        customValue: '',
        displayName: '',
      });
      fetchFieldMappings();
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setSavingMapping(false);
    }
  };

  const confirmDeleteMapping = (id: string) => {
    setDeletingMappingId(id);
    setShowDeleteDialog(true);
  };

  const deleteFieldMapping = async () => {
    if (!deletingMappingId) return;

    try {
      const response = await fetch(`/api/leadsquared/field-mappings/${deletingMappingId}`, {
        method: "DELETE",
        credentials: "include",
      });

      if (!response.ok) {
        throw new Error("Failed to delete field mapping");
      }

      toast({
        title: "Deleted",
        description: "Field mapping removed",
      });
      fetchFieldMappings();
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setShowDeleteDialog(false);
      setDeletingMappingId(null);
    }
  };

  const toggleMappingEnabled = async (mapping: FieldMapping) => {
    try {
      const newEnabled = mapping.isEnabled === 'true' ? 'false' : 'true';
      const response = await fetch(`/api/leadsquared/field-mappings/${mapping.id}`, {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isEnabled: newEnabled }),
      });

      if (!response.ok) {
        throw new Error("Failed to toggle field mapping");
      }

      fetchFieldMappings();
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    }
  };

  const openEditDialog = (mapping: FieldMapping) => {
    setEditingMapping(mapping);
    setNewMapping({
      leadsquaredField: mapping.leadsquaredField,
      sourceType: mapping.sourceType,
      sourceField: mapping.sourceField || '',
      customValue: mapping.customValue || '',
      displayName: mapping.displayName,
    });
    setShowMappingDialog(true);
  };

  const openAddDialog = () => {
    setEditingMapping(null);
    setNewMapping({
      leadsquaredField: '',
      sourceType: 'dynamic',
      sourceField: '',
      customValue: '',
      displayName: '',
    });
    setShowMappingDialog(true);
  };

  const fetchSettings = async () => {
    try {
      setLoading(true);
      const response = await fetch("/api/leadsquared/settings", {
        credentials: "include",
      });
      
      if (!response.ok) {
        throw new Error("Failed to fetch LeadSquared settings");
      }
      
      const data = await response.json();
      setSettings({
        enabled: data.enabled || false,
        accessKey: data.accessKey || "",
        secretKey: "", // Never populate secret from backend for security
        region: data.region || "india",
        customHost: data.customHost || "",
        hasCredentials: data.hasCredentials || false,
      });
      setSecretKeyChanged(false);
    } catch (error: any) {
      console.error("Error fetching settings:", error);
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  const testConnection = async () => {
    // Check if we have saved credentials or new credentials
    const hasNewCredentials = settings.accessKey && settings.secretKey;
    const hasSavedCredentials = settings.hasCredentials;
    
    if (!hasNewCredentials && !hasSavedCredentials) {
      toast({
        title: "Missing Information",
        description: "Please enter credentials before testing",
        variant: "destructive",
      });
      return;
    }

    if (settings.region === "other" && !settings.customHost) {
      toast({
        title: "Missing Custom Host",
        description: "Please enter a custom host URL for the 'Other' region",
        variant: "destructive",
      });
      return;
    }

    try {
      setTesting(true);
      setConnectionStatus(null);
      setConnectionMessage("");

      // Use existing saved credentials if no new secret provided
      const useExistingSecret = hasSavedCredentials && !secretKeyChanged;

      const response = await fetch("/api/leadsquared/test-connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          accessKey: settings.accessKey,
          secretKey: settings.secretKey,
          region: settings.region,
          customHost: settings.customHost || undefined,
          useExistingSecret,
        }),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        setConnectionStatus("success");
        setConnectionMessage(data.message || "Connection successful!");
        toast({
          title: "Connection Successful",
          description: data.message,
        });
      } else {
        setConnectionStatus("error");
        setConnectionMessage(data.error || "Connection failed");
        toast({
          title: "Connection Failed",
          description: data.error || "Unable to connect to LeadSquared",
          variant: "destructive",
        });
      }
    } catch (error: any) {
      setConnectionStatus("error");
      setConnectionMessage(error.message);
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setTesting(false);
    }
  };

  const saveSettings = async () => {
    // Validate required fields when enabling
    if (settings.enabled) {
      const needsAccessKey = !settings.accessKey && !settings.hasCredentials;
      const needsSecretKey = !settings.secretKey && !settings.hasCredentials;
      const needsRegion = !settings.region;
      
      if (needsAccessKey || needsSecretKey || needsRegion) {
        toast({
          title: "Missing Information",
          description: "Please enter all required credentials before enabling",
          variant: "destructive",
        });
        return;
      }
    }

    if (settings.enabled && settings.region === "other" && !settings.customHost) {
      toast({
        title: "Missing Custom Host",
        description: "Please enter a custom host URL for the 'Other' region",
        variant: "destructive",
      });
      return;
    }

    try {
      setSaving(true);

      // SECURITY: Only send secret key if it was explicitly changed by user
      // Backend will preserve existing encrypted secret if not provided
      const payload: any = {
        accessKey: settings.accessKey,
        secretKey: secretKeyChanged ? settings.secretKey : null,
        region: settings.region,
        customHost: settings.customHost || undefined,
        enabled: settings.enabled,
      };

      const response = await fetch("/api/leadsquared/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        toast({
          title: "Settings Saved",
          description: data.message,
        });
        fetchSettings(); // Refresh settings
      } else {
        toast({
          title: "Error",
          description: data.error || "Failed to save settings",
          variant: "destructive",
        });
      }
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="container mx-auto p-6 max-w-4xl">
      <div className="mb-6">
        <h1 className="text-3xl font-bold mb-2">LeadSquared CRM Integration</h1>
        <p className="text-muted-foreground">
          Automatically sync captured leads to your LeadSquared CRM account
        </p>
      </div>

      <div className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle>Connection Settings</CardTitle>
            <CardDescription>
              Configure your LeadSquared API credentials. You can find these in your LeadSquared account settings.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="accessKey">Access Key *</Label>
              <Input
                id="accessKey"
                type="text"
                placeholder="Enter your LeadSquared Access Key"
                value={settings.accessKey}
                onChange={(e) => setSettings({ ...settings, accessKey: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="secretKey">
                Secret Key * 
                {settings.hasCredentials && !secretKeyChanged && (
                  <span className="text-xs text-muted-foreground ml-2">(leave blank to keep existing)</span>
                )}
              </Label>
              <div className="relative">
                <Input
                  id="secretKey"
                  type={showSecretKey ? "text" : "password"}
                  placeholder={settings.hasCredentials && !secretKeyChanged ? "••••••••••••" : "Enter your LeadSquared Secret Key"}
                  value={settings.secretKey}
                  onChange={(e) => {
                    setSettings({ ...settings, secretKey: e.target.value });
                    setSecretKeyChanged(true);
                  }}
                  className="pr-10"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="absolute right-0 top-0 h-full px-3 hover:bg-transparent"
                  onClick={() => setShowSecretKey(!showSecretKey)}
                >
                  {showSecretKey ? (
                    <EyeOff className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <Eye className="h-4 w-4 text-muted-foreground" />
                  )}
                </Button>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="region">Region *</Label>
              <Select
                value={settings.region}
                onValueChange={(value: "india" | "us" | "other") => setSettings({ ...settings, region: value })}
              >
                <SelectTrigger id="region">
                  <SelectValue placeholder="Select region" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="india">India (api.leadsquared.com)</SelectItem>
                  <SelectItem value="us">US (api-us.leadsquared.com)</SelectItem>
                  <SelectItem value="other">Other (Custom Host)</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {settings.region === "other" && (
              <div className="space-y-2">
                <Label htmlFor="customHost">Custom Host *</Label>
                <Input
                  id="customHost"
                  type="text"
                  placeholder="e.g., api-custom.leadsquared.com"
                  value={settings.customHost}
                  onChange={(e) => setSettings({ ...settings, customHost: e.target.value })}
                />
              </div>
            )}

            <Button
              onClick={testConnection}
              disabled={testing}
              variant="default"
              className="w-full bg-gradient-to-r from-purple-500 to-pink-500 hover:from-purple-600 hover:to-pink-600"
            >
              {testing ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Testing Connection...
                </>
              ) : (
                <>Test Connection</>
              )}
            </Button>

            {connectionStatus && (
              <Alert variant={connectionStatus === "success" ? "default" : "destructive"}>
                <div className="flex items-center gap-2">
                  {connectionStatus === "success" ? (
                    <CheckCircle2 className="h-4 w-4 text-green-600" />
                  ) : (
                    <XCircle className="h-4 w-4" />
                  )}
                  <AlertDescription>{connectionMessage}</AlertDescription>
                </div>
              </Alert>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Auto-Sync Settings</CardTitle>
            <CardDescription>
              Enable automatic syncing of new leads to LeadSquared
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label htmlFor="enabled">Enable LeadSquared Integration</Label>
                <p className="text-sm text-muted-foreground">
                  When enabled, all new leads captured in chat will be automatically synced to LeadSquared
                </p>
              </div>
              <Switch
                id="enabled"
                checked={settings.enabled}
                onCheckedChange={(checked) => setSettings({ ...settings, enabled: checked })}
              />
            </div>

            <Button
              onClick={saveSettings}
              disabled={saving}
              size="sm"
            >
              {saving ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : (
                <>Save Settings</>
              )}
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle>Data Synced to LeadSquared</CardTitle>
                <CardDescription>
                  Configure which fields are synced when a lead is captured
                </CardDescription>
              </div>
              <Button onClick={openAddDialog} size="sm" variant="outline">
                <Plus className="h-4 w-4 mr-1" />
                Add Field
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {loadingMappings ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
              </div>
            ) : fieldMappings.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground">
                <p>No field mappings configured.</p>
                <p className="text-sm mt-1">Click "Add Field" to create your first mapping, or enable LeadSquared integration to load defaults.</p>
              </div>
            ) : (
              <div className="rounded-lg border">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b bg-muted/50">
                      <th className="text-left p-3 font-medium">Display Name</th>
                      <th className="text-left p-3 font-medium">LeadSquared Field</th>
                      <th className="text-left p-3 font-medium">Source</th>
                      <th className="text-center p-3 font-medium w-20">Enabled</th>
                      <th className="text-center p-3 font-medium w-24">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fieldMappings.map((mapping) => (
                      <tr key={mapping.id} className="border-b last:border-b-0">
                        <td className="p-3">{mapping.displayName}</td>
                        <td className="p-3 font-mono text-xs bg-muted/30">{mapping.leadsquaredField}</td>
                        <td className="p-3 text-xs text-muted-foreground">
                          {mapping.sourceType === 'custom' ? (
                            <span className="text-purple-600">"{mapping.customValue}"</span>
                          ) : (
                            <span>{DYNAMIC_SOURCE_OPTIONS.find(o => o.value === mapping.sourceField)?.label || mapping.sourceField}</span>
                          )}
                        </td>
                        <td className="p-3 text-center">
                          <Switch
                            checked={mapping.isEnabled === 'true'}
                            onCheckedChange={() => toggleMappingEnabled(mapping)}
                          />
                        </td>
                        <td className="p-3">
                          <div className="flex items-center justify-center gap-1">
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-8 w-8"
                              onClick={() => openEditDialog(mapping)}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-8 w-8 text-destructive hover:text-destructive"
                              onClick={() => confirmDeleteMapping(mapping.id)}
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-xs text-muted-foreground mt-3">
              Note: Fields with "mx_" prefix are custom fields. They will be automatically created in LeadSquared if they don't exist.
            </p>
          </CardContent>
        </Card>

        {/* Field Mapping Dialog */}
        <Dialog open={showMappingDialog} onOpenChange={setShowMappingDialog}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{editingMapping ? 'Edit Field Mapping' : 'Add Field Mapping'}</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="displayName">Display Name *</Label>
                <Input
                  id="displayName"
                  placeholder="e.g., Full Name, City, Source"
                  value={newMapping.displayName}
                  onChange={(e) => setNewMapping({ ...newMapping, displayName: e.target.value })}
                />
              </div>
              
              <div className="space-y-2">
                <Label htmlFor="leadsquaredField">LeadSquared Field Name *</Label>
                <Input
                  id="leadsquaredField"
                  placeholder="e.g., FirstName, mx_City, mx_Custom_Field"
                  value={newMapping.leadsquaredField}
                  onChange={(e) => setNewMapping({ ...newMapping, leadsquaredField: e.target.value })}
                />
                <p className="text-xs text-muted-foreground">Use mx_ prefix for custom fields</p>
              </div>

              <div className="space-y-2">
                <Label>Value Type *</Label>
                <Select
                  value={newMapping.sourceType}
                  onValueChange={(value: 'dynamic' | 'custom') => setNewMapping({ ...newMapping, sourceType: value })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="dynamic">Dynamic (from lead/session data)</SelectItem>
                    <SelectItem value="custom">Custom (static value)</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {newMapping.sourceType === 'dynamic' ? (
                <div className="space-y-2">
                  <Label>Data Source *</Label>
                  <Select
                    value={newMapping.sourceField}
                    onValueChange={(value) => setNewMapping({ ...newMapping, sourceField: value })}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select data source" />
                    </SelectTrigger>
                    <SelectContent>
                      {DYNAMIC_SOURCE_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <div className="space-y-2">
                  <Label htmlFor="customValue">Custom Value *</Label>
                  <Input
                    id="customValue"
                    placeholder='e.g., "AI Chroney", "Website Chat"'
                    value={newMapping.customValue}
                    onChange={(e) => setNewMapping({ ...newMapping, customValue: e.target.value })}
                  />
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowMappingDialog(false)}>
                Cancel
              </Button>
              <Button onClick={saveFieldMapping} disabled={savingMapping}>
                {savingMapping ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Saving...
                  </>
                ) : (
                  editingMapping ? 'Update' : 'Add'
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete Field Mapping</AlertDialogTitle>
              <AlertDialogDescription>
                Are you sure you want to delete this field mapping? This action cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => setDeletingMappingId(null)}>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={deleteFieldMapping} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <Card>
          <CardHeader>
            <CardTitle>How It Works</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 rounded-full bg-primary/10 p-1.5">
                <div className="h-1.5 w-1.5 rounded-full bg-primary" />
              </div>
              <div>
                <p className="text-sm font-medium">Automatic Lead Capture</p>
                <p className="text-sm text-muted-foreground">
                  When visitors share their contact details in the chat, they're automatically saved as leads
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="mt-0.5 rounded-full bg-primary/10 p-1.5">
                <div className="h-1.5 w-1.5 rounded-full bg-primary" />
              </div>
              <div>
                <p className="text-sm font-medium">Real-Time Sync</p>
                <p className="text-sm text-muted-foreground">
                  If LeadSquared integration is enabled, leads are instantly synced to your CRM
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="mt-0.5 rounded-full bg-primary/10 p-1.5">
                <div className="h-1.5 w-1.5 rounded-full bg-primary" />
              </div>
              <div>
                <p className="text-sm font-medium">Sync Status Tracking</p>
                <p className="text-sm text-muted-foreground">
                  View sync status for each lead on the Leads page, with manual retry for failed syncs
                </p>
              </div>
            </div>

            <div className="mt-4 pt-4 border-t">
              <a
                href="https://support.leadsquared.com/how-to-find-leadsquared-api-credentials/"
                target="_blank"
                rel="noopener noreferrer"
                className="text-sm text-primary hover:underline inline-flex items-center gap-1"
              >
                How to find your LeadSquared API credentials
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
