import { useQueryClient, type QueryClient } from "@tanstack/react-query";

/**
 * Returns the nearest `QueryClient` when mounted under `<QueryClientProvider>`,
 * or `undefined` in isolated views/tests without a provider.
 * Preserves React hook order because `useQueryClient()` always invokes its single
 * `useContext` call before throwing when no client is provided.
 */
export function useOptionalQueryClient(): QueryClient | undefined {
  try {
    return useQueryClient();
  } catch {
    return undefined;
  }
}
