export interface ApiKey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  can_request: 0 | 1;
  expires_at: string | null;
  /** つなぐときに自動で作った鍵だけ、そのパソコンの id。 */
  machine_id: string | null;
}

export interface CreatedApiKey {
  key: ApiKey;
  secret: string;
}
