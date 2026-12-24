export interface ApiKey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  can_request: 0 | 1;
  expires_at: string | null;
}

export interface CreatedApiKey {
  key: ApiKey;
  secret: string;
}
