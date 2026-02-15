import type { User } from "../schema";
import type { BusinessAccountDto, ProductTier, SystemMode } from "./businessAccount";

// MeResponseDto - Response type for /api/auth/me endpoint
export type MeResponseDto = User & {
  activeBusinessAccountId?: string | null; // For multi-account switching
  businessAccount?: {
    id: string;
    name: string;
    status: string;
    productTier: ProductTier;
    systemMode: SystemMode;
    shopifyEnabled: boolean;
    appointmentsEnabled: boolean;
    voiceModeEnabled: boolean;
    jewelryShowcaseEnabled: boolean;
    supportTicketsEnabled: boolean;
    whatsappEnabled: boolean;
    instagramEnabled: boolean;
    chroneyEnabled: boolean;
  } | null;
};

// Convert User with optional BusinessAccount to MeResponseDto
export function toMeResponseDto(
  user: User,
  businessAccount?: BusinessAccountDto | null,
  activeBusinessAccountId?: string | null
): MeResponseDto {
  if (businessAccount) {
    return {
      ...user,
      activeBusinessAccountId: activeBusinessAccountId || null,
      businessAccount: {
        id: businessAccount.id,
        name: businessAccount.name,
        status: businessAccount.status,
        productTier: businessAccount.productTier,
        systemMode: businessAccount.systemMode,
        shopifyEnabled: businessAccount.shopifyEnabled,
        appointmentsEnabled: businessAccount.appointmentsEnabled,
        voiceModeEnabled: businessAccount.voiceModeEnabled,
        jewelryShowcaseEnabled: businessAccount.jewelryShowcaseEnabled,
        supportTicketsEnabled: businessAccount.supportTicketsEnabled,
        whatsappEnabled: businessAccount.whatsappEnabled,
        instagramEnabled: businessAccount.instagramEnabled,
        chroneyEnabled: businessAccount.chroneyEnabled,
      },
    };
  }
  
  return {
    ...user,
    activeBusinessAccountId: activeBusinessAccountId || null,
    businessAccount: null,
  };
}
