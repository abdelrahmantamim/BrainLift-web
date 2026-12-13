import { QueryClient } from '@tanstack/react-query';

/**
 * The app's single React Query client. It lives in its own module so code
 * outside the React tree (sign-out in the auth store) can clear it.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000, // 5 minutes
      gcTime: 10 * 60 * 1000, // 10 minutes
    },
  },
});
