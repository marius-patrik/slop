/** @jsxImportSource ../../../src/v2 */
// lucide-react stand-ins: named span carrying the panel's Tailwind
// className through unchanged. Real extraction needs an icon set
// (lucide paths -> Rune/SVG); names + classes are the contract here.
import type { FC } from "../../../src/v2/jsx-runtime.ts";

const icon = (name: string): FC<{ className?: string }> =>
  ({ className }) => <span data-icon={name} class={className ?? ""} />;

export const CircleAlert = icon("CircleAlert");
export const CircleCheck = icon("CircleCheck");
export const Info = icon("Info");
export const RefreshCw = icon("RefreshCw");
export const TriangleAlert = icon("TriangleAlert");
