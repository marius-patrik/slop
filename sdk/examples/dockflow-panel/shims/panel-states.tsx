/** @jsxImportSource ../../../src/v2 */
// @/components/PanelStates stand-ins. Real file is 225 LOC pulling
// ui/alert, ui/button, ui/empty, ui/kbd, ui/skeleton, AnimatedIcon,
// app-store, i18n — extracting it unchanged is the next slice.
// isUnauthorized logic copied verbatim (pure function).
import type { FC } from "../../../src/v2/jsx-runtime.ts";

export function isUnauthorized(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { data?: { code?: string } | undefined; message?: string };
  return (
    candidate.data?.code === "UNAUTHORIZED" ||
    candidate.message?.toLowerCase().includes("unauthorized") === true
  );
}

export const SignInRequired: FC = () => <div data-panel-state="sign-in">Sign in required</div>;
export const PanelLoading: FC<{ label?: string }> = ({ label }) => (
  <div data-panel-state="loading" role="status">{label ?? "Loading…"}</div>
);
export const PanelError: FC<{ title?: string; error: unknown; onRetry?: () => void }> = ({ title, error, onRetry }) => (
  <div data-panel-state="error">
    <p>{title ?? "Something went wrong"}</p>
    <p>{error instanceof Error ? error.message : "Something went wrong loading this panel."}</p>
    {onRetry ? <button type="button" onClick={onRetry}>Retry</button> : null}
  </div>
);
