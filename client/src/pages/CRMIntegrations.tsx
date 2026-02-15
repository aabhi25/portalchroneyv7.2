import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ArrowRight, CheckCircle2 } from "lucide-react";
import { useLocation } from "wouter";

export default function CRMIntegrations() {
  const [, setLocation] = useLocation();

  const crmIntegrations = [
    {
      id: "leadsquared",
      name: "LeadSquared",
      description: "Automatically sync captured leads to your LeadSquared CRM account",
      features: [
        "Real-time lead sync",
        "Multi-region support (India, US, Custom)",
        "Secure credential storage",
        "Sync status tracking",
      ],
      available: true,
      route: "/admin/leadsquared",
    },
    // Future CRM integrations can be added here
    // {
    //   id: "salesforce",
    //   name: "Salesforce",
    //   description: "Connect with Salesforce CRM",
    //   features: [],
    //   available: false,
    //   route: "/salesforce",
    // },
  ];

  return (
    <div className="container mx-auto p-6 max-w-6xl">
      <div className="mb-6">
        <h1 className="text-3xl font-bold mb-2">CRM Integrations</h1>
        <p className="text-muted-foreground">
          Connect your favorite CRM to automatically sync leads captured by Chroney
        </p>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        {crmIntegrations.map((crm) => (
          <Card key={crm.id} className="relative overflow-hidden">
            <CardHeader>
              <div className="flex items-start justify-between">
                <div>
                  <CardTitle className="text-xl">{crm.name}</CardTitle>
                  <CardDescription className="mt-2">
                    {crm.description}
                  </CardDescription>
                </div>
                {crm.available && (
                  <div className="flex items-center gap-1 text-xs font-medium text-green-600 bg-green-50 dark:bg-green-950 dark:text-green-400 px-2 py-1 rounded-full">
                    <CheckCircle2 className="h-3 w-3" />
                    Available
                  </div>
                )}
              </div>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {crm.features.length > 0 && (
                  <div>
                    <p className="text-sm font-medium mb-2">Features:</p>
                    <ul className="space-y-1.5">
                      {crm.features.map((feature, index) => (
                        <li key={index} className="flex items-center gap-2 text-sm text-muted-foreground">
                          <div className="h-1.5 w-1.5 rounded-full bg-primary" />
                          {feature}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <Button
                  onClick={() => setLocation(crm.route)}
                  disabled={!crm.available}
                  className={crm.available ? "w-full bg-gradient-to-r from-purple-500 to-blue-500 hover:from-purple-600 hover:to-blue-600" : "w-full"}
                  variant={crm.available ? "default" : "outline"}
                >
                  {crm.available ? (
                    <>
                      Configure Integration
                      <ArrowRight className="ml-2 h-4 w-4" />
                    </>
                  ) : (
                    "Coming Soon"
                  )}
                </Button>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle>How CRM Integration Works</CardTitle>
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
              <p className="text-sm font-medium">Choose Your CRM</p>
              <p className="text-sm text-muted-foreground">
                Configure your preferred CRM integration with your API credentials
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
                If CRM integration is enabled, leads are instantly synced to your CRM platform
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-full bg-primary/10 p-1.5">
              <div className="h-1.5 w-1.5 rounded-full bg-primary" />
            </div>
            <div>
              <p className="text-sm font-medium">Track Sync Status</p>
              <p className="text-sm text-muted-foreground">
                View sync status for each lead on the Leads page, with manual retry for failed syncs
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
