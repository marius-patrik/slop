/** @jsxImportSource ../../../src/v2 */
// @/components/ui/input stand-in. Real Input (29 LOC) wraps
// @base-ui/react/input + cn() + resolveInputAttributes + a long
// Tailwind class string — that styling/behaviour is NOT reproduced
// here; props (value/onChange/placeholder/aria-label) pass through.
import type { FC } from "../../../src/v2/jsx-runtime.ts";

export const Input: FC<{
  value?: string;
  placeholder?: string;
  "aria-label"?: string;
  onChange?: (event: { target: { value: string } }) => void;
}> = ({ value, placeholder, onChange, ...rest }) => (
  <input value={value ?? ""} placeholder={placeholder ?? ""} aria-label={rest["aria-label"] ?? ""} onChange={onChange} />
);
