"use client";

import {
  isServer,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { IsMobileProvider } from "@/hooks/useIsMobile";

let browserQueryClient: QueryClient | undefined;

// A module-level client would be shared by every request the server renders:
// a church rendered once keeps its first data forever, so later visitors get
// stale schedules that no longer match what the browser hydrates with.
const getQueryClient = () => {
  if (isServer) return new QueryClient();
  browserQueryClient ??= new QueryClient();
  return browserQueryClient;
};

export default function Providers({ children }: { children: React.ReactNode }) {
  const queryClient = getQueryClient();
  return (
    <QueryClientProvider client={queryClient}>
      <IsMobileProvider>{children}</IsMobileProvider>
    </QueryClientProvider>
  );
}
