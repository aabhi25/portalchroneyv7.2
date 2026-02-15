import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { LogOut, Eye } from "lucide-react";
import { useLocation } from "wouter";

interface ImpersonationStatusResponse {
  isImpersonating: boolean;
  impersonating: {
    businessAccountId: string;
    businessAccountName: string;
  } | null;
}

export function ImpersonationBanner() {
  const [, navigate] = useLocation();

  const { data: status } = useQuery<ImpersonationStatusResponse>({
    queryKey: ["/api/super-admin/impersonate/status"],
    staleTime: 30000,
  });

  const exitMutation = useMutation({
    mutationFn: async () => {
      return await apiRequest<{ success: boolean; message: string }>(
        "POST",
        "/api/super-admin/impersonate/exit"
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/me"] });
      queryClient.invalidateQueries({ queryKey: ["/api/super-admin/impersonate/status"] });
      navigate("/super-admin");
    },
  });

  if (!status?.isImpersonating || !status.impersonating) {
    return null;
  }

  return (
    <div className="bg-gradient-to-r from-amber-500 to-orange-500 text-white px-4 py-2 flex items-center justify-between shadow-md">
      <div className="flex items-center gap-2">
        <Eye className="h-4 w-4" />
        <span className="text-sm font-medium">
          Viewing as: <strong>{status.impersonating.businessAccountName}</strong>
        </span>
      </div>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => exitMutation.mutate()}
        disabled={exitMutation.isPending}
        className="h-7 text-xs bg-white/20 hover:bg-white/30 text-white border-0"
      >
        <LogOut className="h-3 w-3 mr-1" />
        {exitMutation.isPending ? "Exiting..." : "Exit View"}
      </Button>
    </div>
  );
}
