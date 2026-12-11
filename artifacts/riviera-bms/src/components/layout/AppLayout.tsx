import { TooltipProvider } from "@/components/ui/tooltip";
import React from "react";
import { PermissionProvider, usePermissions } from "@/lib/permissions";
import { useLocation } from "wouter";
import { Sidebar } from "./Sidebar";
import { HeaderBar } from "./HeaderBar";
import { BottomNav } from "./BottomNav";
import { PrintProvider } from "@/lib/print";
import { useGlobalShortcuts } from "@/lib/shortcuts";

interface AppLayoutProps {
  children: React.ReactNode;
}

function LayoutContent({ children }: AppLayoutProps) {
  const [, navigate] = useLocation();
  const { canWrite, user } = usePermissions();
  useGlobalShortcuts(navigate, canWrite);

  return (
    <div data-permission-role={user?.role ?? "unverified"} className="flex h-screen w-full rv-floor overflow-hidden">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:start-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:p-3"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("main-content")?.focus();
        }}
      >
        تجاوز إلى المحتوى الرئيسي
      </a>
      {/* Desktop sidebar — floating rounded panel with breathing room */}
      <div className="hidden lg:block h-full shrink-0 py-3 ps-3">
        <Sidebar />
      </div>

      <main className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <HeaderBar />
        {/* Extra bottom padding on mobile so content clears the floating bottom nav */}
        <div id="main-content" tabIndex={-1} className="flex-1 overflow-auto px-3 sm:px-5 pt-0 pb-24 lg:pb-5 scrollbar-thin">
          <div className="max-w-7xl mx-auto min-w-0 rv-page" data-rv-page>
            {children}
          </div>
        </div>
      </main>

      {/* Mobile navigation — floating glossy-black bottom bar + fold-up "more" sheet */}
      <BottomNav />
    </div>
  );
}

export default function AppLayout({ children }: AppLayoutProps) {
  return (
    <PermissionProvider>
      <TooltipProvider>
        <PrintProvider><LayoutContent>{children}</LayoutContent></PrintProvider>
      </TooltipProvider>
    </PermissionProvider>
  );
}
