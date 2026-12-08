import { createContext, useContext, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { getMe, type User } from "@workspace/api-client-react";
import { Button, type ButtonProps } from "@/components/ui/button";

export function permissionsFor(role: unknown) {
  return { canWrite: role === "admin" || role === "manager", canManageUsers: role === "admin" };
}
type State = ReturnType<typeof permissionsFor> & { user: User | null; ready: boolean };
const PermissionContext = createContext<State>({ user: null, ready: false, ...permissionsFor(null) });

export function PermissionProvider({ children }: { children: ReactNode }) {
  // Do not authorize from localStorage or from an old token's role claim.
  // Revalidate on focus and every 15s while visible; an error fails closed.
  const identity = useQuery({
    queryKey: ["/api/auth/me"],
    queryFn: ({signal}) => getMe({signal}),
    staleTime: 0, gcTime: 0, retry: false,
    refetchOnMount: "always", refetchOnWindowFocus: "always",
    refetchOnReconnect: "always", refetchInterval: 15000,
  });
  const ready = identity.isFetchedAfterMount && !identity.isError && !!identity.data;
  const user = ready ? identity.data ?? null : null;
  return <PermissionContext.Provider value={{ user, ready, ...permissionsFor(user?.role) }}>
    {children}
  </PermissionContext.Provider>;
}

export function usePermissions() { return useContext(PermissionContext); }

/** Only for mutations. Read, print, filter, navigation and download keep Button. */
export function PermissionButton({ permission = "write", ...props }: ButtonProps & { permission?: "write" | "users" }) {
  const {canWrite, canManageUsers} = usePermissions();
  if (!(permission === "users" ? canManageUsers : canWrite)) return null;
  return <Button {...props} data-permission={permission}/>;
}
