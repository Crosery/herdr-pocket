import type { ReactNode } from "react";

export interface MobileSdkPluginPalette {
  dark?: boolean;
  ink: string;
  muted: string;
  faint?: string;
  primary: string;
  onPrimary: string;
  divider: string;
  surface: string;
  surface2: string;
  accentText: string;
  accentContainer?: string;
  warn?: string;
  warnContainer?: string;
  error?: string;
  errorContainer?: string;
}

export interface MobileSdkPluginCenterUi {
  renderInput?: (props: {
    value: string;
    onChangeText: (v: string) => void;
    placeholder?: string;
    secureTextEntry?: boolean;
  }) => ReactNode;
  renderToggle?: (props: {
    value: boolean;
    disabled?: boolean;
    label: string;
    onChange: (v: boolean) => void;
  }) => ReactNode;
}
