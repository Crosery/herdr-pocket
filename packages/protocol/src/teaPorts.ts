export interface TeaTransportRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
}

export interface TeaTransport {
  readonly isDemo?: boolean;
  request<T>(path: string, opts?: TeaTransportRequestOptions): Promise<T>;
}

export interface TeaKeyStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}
