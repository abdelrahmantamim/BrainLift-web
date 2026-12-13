import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuthStore } from '@/store/authStore';
import { authService } from '@/services/auth.service';
import { setAppNavigator } from '@/lib/authNavigation';
import { TOKEN_KEY, USER_KEY } from '@/config/constants';

/**
 * App-level sign-in plumbing. Rendered once inside the router; draws nothing.
 *  - restores the stored session on start (never waiting for the network
 *    when a user is stored) and starts sync for that user;
 *  - re-checks the session quietly when the connection returns;
 *  - follows sign-ins and sign-outs made in other tabs;
 *  - lets the auth store navigate with the router.
 */
export function AuthBootstrap(): null {
  const navigate = useNavigate();

  useEffect(() => {
    setAppNavigator((to, options) => navigate(to, options));
    return () => setAppNavigator(null);
  }, [navigate]);

  useEffect(() => {
    void useAuthStore.getState().checkAuth();

    const handleOnline = () => {
      void authService.flushPendingSignOuts();
      void useAuthStore.getState().revalidate();
    };

    const handleStorage = (event: StorageEvent) => {
      // `key === null` is localStorage.clear() in another tab.
      if (event.key === null || event.key === TOKEN_KEY || event.key === USER_KEY) {
        void useAuthStore.getState().syncWithStorage();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  return null;
}
