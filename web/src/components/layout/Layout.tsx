import React, { useState, useEffect } from 'react';
import { Outlet } from 'react-router-dom';
import { Sidebar } from './Sidebar';
import { BottomNav } from './BottomNav';
import { Header } from './Header';
import { cn } from '@/lib/utils';

export const Layout: React.FC = () => {
  // Measured up front so a phone never flashes the desktop sidebar on first paint.
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.innerWidth < 1024);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(isMobile);
  const [showMobileSidebar, setShowMobileSidebar] = useState(false);

  useEffect(() => {
    const checkScreenSize = () => {
      setIsMobile(window.innerWidth < 1024);
      if (window.innerWidth < 1024) {
        setSidebarCollapsed(true);
      }
    };

    checkScreenSize();
    window.addEventListener('resize', checkScreenSize);
    return () => window.removeEventListener('resize', checkScreenSize);
  }, []);

  const toggleSidebar = () => {
    if (isMobile) {
      setShowMobileSidebar(!showMobileSidebar);
    } else {
      setSidebarCollapsed(!sidebarCollapsed);
    }
  };

  return (
    <div className="min-h-screen bg-pg-cream">
      {/* Desktop Sidebar */}
      {!isMobile && (
        <Sidebar isCollapsed={sidebarCollapsed} onToggle={toggleSidebar} />
      )}

      {/* Mobile Sidebar Overlay */}
      {isMobile && showMobileSidebar && (
        <>
          <div
            className="fixed inset-0 bg-black/50 z-40 lg:hidden"
            onClick={() => setShowMobileSidebar(false)}
          />
          <div className="fixed left-0 top-0 h-full w-64 z-50 lg:hidden">
            <Sidebar isCollapsed={false} onToggle={() => setShowMobileSidebar(false)} />
          </div>
        </>
      )}

      {/* Header */}
      <Header
        onMenuClick={toggleSidebar}
        showMenuButton={isMobile}
        sidebarWidth={isMobile ? 'none' : sidebarCollapsed ? 'collapsed' : 'expanded'}
      />

      {/* Main Content */}
      <main
        className={cn(
          "relative min-h-screen pt-16 transition-all duration-300",
          !isMobile && (sidebarCollapsed ? "lg:pl-20" : "lg:pl-64"),
          isMobile && "pb-20"
        )}
      >
        <div className="relative z-10 min-w-0 p-3 sm:p-4 lg:p-6">
          <Outlet />
        </div>
      </main>

      {/* Mobile Bottom Navigation */}
      {isMobile && <BottomNav />}
    </div>
  );
};
