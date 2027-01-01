/** Plain data shared by option producers and the picker. No component dependency. */
export interface SelectOption {
  value: string;
  label: string;
  badge?: string;
  tone?: "default" | "accent";
  group?: string;
  /** Optional color dots (e.g. theme swatches) rendered before the label in trigger & menu items. */
  swatches?: readonly string[];
}
