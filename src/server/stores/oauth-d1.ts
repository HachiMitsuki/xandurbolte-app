import type { D1Database } from '@cloudflare/workers-types';
import type { ApiKeyRecord, OAuthClientRecord, OAuthStore, OAuthTokenRecord } from './types';

type ClientRow = Omit<OAuthClientRecord, 'redirect_uris'> & { redirect_uris: string };

export function createD1OAuthStore(db: D1Database): OAuthStore {
  return {
    async createClient(client, limit) {
      const [today, previous = today] = limit.countHashes;
      const result = await db.prepare(`
        INSERT INTO oauth_clients (id, client_name, redirect_uris, token_endpoint_auth_method, secret_hash, registration_ip_hash, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE (? = 0 OR (SELECT COUNT(*) FROM oauth_clients WHERE registration_ip_hash IN (?, ?) AND created_at >= ?) < ?)
      `).bind(client.id, client.client_name, JSON.stringify(client.redirect_uris), client.token_endpoint_auth_method,
        client.secret_hash, client.registration_ip_hash, client.created_at,
        limit.hourly, today, previous, limit.hourlySince, limit.hourly).run();
      return result.meta.changes === 1;
    },
    async deleteUnusedClients(before, now) {
      const result = await db.prepare(`
        DELETE FROM oauth_clients WHERE created_at < ?
          AND NOT EXISTS (SELECT 1 FROM oauth_tokens WHERE client_id = oauth_clients.id)
          AND NOT EXISTS (SELECT 1 FROM oauth_codes WHERE client_id = oauth_clients.id AND used_at IS NULL AND expires_at > ?)
      `).bind(before, now).run();
      return result.meta.changes;
    },
    async findClient(id) {
      const row = await db.prepare('SELECT * FROM oauth_clients WHERE id = ?').bind(id).first<ClientRow>();
      if (!row) return null;
      try {
        const uris: unknown = JSON.parse(row.redirect_uris);
        if (!Array.isArray(uris) || uris.some((u) => typeof u !== 'string')) return null;
        return { ...row, redirect_uris: uris as string[] };
      } catch { return null; }
    },
    async createCode(code) {
      await db.prepare('INSERT INTO oauth_codes (code_hash, client_id, client_name, user_id, redirect_uri, code_challenge, resource, created_at, expires_at, used_at, can_request) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)')
        .bind(code.code_hash, code.client_id, code.client_name, code.user_id, code.redirect_uri, code.code_challenge, code.resource, code.created_at, code.expires_at, code.can_request).run();
    },
    findCode: (hash) => db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').bind(hash).first<import('./types').OAuthCodeRecord>(),
    async consumeCode(hash, now, tokenId) {
      return (await db.prepare(`
        UPDATE oauth_codes SET used_at = ?, grant_token_id = ?
        WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
      `).bind(now, tokenId, hash, now).run()).meta.changes === 1;
    },
    async revokeReusedCode(codeHash, now) {
      await db.batch([
        db.prepare('UPDATE oauth_codes SET reused_at = COALESCE(reused_at, ?) WHERE code_hash = ?').bind(now, codeHash),
        db.prepare(`
          UPDATE oauth_tokens SET revoked_at = ?
          WHERE id = (SELECT grant_token_id FROM oauth_codes WHERE code_hash = ?) AND revoked_at IS NULL
        `).bind(now, codeHash),
        db.prepare(`
          UPDATE api_keys SET revoked_at = ?
          WHERE id = (SELECT api_key_id FROM oauth_tokens WHERE id = (SELECT grant_token_id FROM oauth_codes WHERE code_hash = ?))
            AND revoked_at IS NULL
        `).bind(now, codeHash),
      ]);
    },
    async createGrant(key: ApiKeyRecord, token: OAuthTokenRecord, codeHash, limit = 0) {
      // 使用済みにしてから鍵を作るまでに再使用が判明した場合、両方の INSERT を止める。
      const [, inserted] = await db.batch([
        db.prepare(`
          INSERT INTO api_keys (id, user_id, name, key_hash, created_at, last_used_at, revoked_at, can_request, expires_at)
          SELECT ?, ?, ?, ?, ?, NULL, NULL, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM oauth_codes WHERE code_hash = ? AND reused_at IS NOT NULL)
            AND (? = 0 OR (SELECT COUNT(*) FROM api_keys WHERE user_id = ? AND revoked_at IS NULL) < ?)
        `).bind(key.id, key.user_id, key.name, key.key_hash, key.created_at, key.can_request, key.expires_at, codeHash, limit, key.user_id, limit),
        db.prepare(`
          INSERT INTO oauth_tokens (id, api_key_id, client_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at, revoked_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
          WHERE changes() = 1
        `).bind(token.id, token.api_key_id, token.client_id, token.access_hash, token.access_expires_at,
          token.refresh_hash, token.refresh_expires_at, token.created_at),
      ]);
      return inserted!.meta.changes === 1;
    },
    findByAccessHash: (hash, now) => db.prepare(`
      SELECT k.* FROM oauth_tokens t JOIN api_keys k ON k.id = t.api_key_id
      WHERE t.access_hash = ? AND t.revoked_at IS NULL AND t.access_expires_at > ? AND k.revoked_at IS NULL
    `).bind(hash, now).first<ApiKeyRecord>(),
    findByRefreshHash: (hash, now) => db.prepare(`
      SELECT t.* FROM oauth_tokens t JOIN api_keys k ON k.id = t.api_key_id
      WHERE t.refresh_hash = ? AND t.revoked_at IS NULL AND t.refresh_expires_at > ? AND k.revoked_at IS NULL
    `).bind(hash, now).first<OAuthTokenRecord>(),
    async rotate(id, oldRefreshHash, next, now) {
      const [, updated] = await db.batch([
        db.prepare(`
          INSERT INTO oauth_used_refresh (refresh_hash, token_id, expires_at)
          SELECT refresh_hash, id, refresh_expires_at FROM oauth_tokens
          WHERE id = ? AND refresh_hash = ? AND revoked_at IS NULL
        `).bind(id, oldRefreshHash),
        db.prepare(`
          UPDATE oauth_tokens SET access_hash = ?, access_expires_at = ?, refresh_hash = ?, refresh_expires_at = ?
          WHERE id = ? AND refresh_hash = ? AND revoked_at IS NULL
        `).bind(next.access_hash, next.access_expires_at, next.refresh_hash, next.refresh_expires_at, id, oldRefreshHash),
        db.prepare('DELETE FROM oauth_used_refresh WHERE expires_at <= ?').bind(now),
      ]);
      return updated!.meta.changes === 1;
    },
    async revokeReusedRefresh(hash, now, clientId) {
      // 何回取り替えても許可の id と API 鍵の id は変わらない。
      const grant = await db.prepare(`
        SELECT t.id, t.api_key_id FROM oauth_used_refresh u JOIN oauth_tokens t ON t.id = u.token_id
        WHERE u.refresh_hash = ? AND u.expires_at > ? AND (? IS NULL OR t.client_id = ?)
      `).bind(hash, now, clientId ?? null, clientId ?? null).first<Pick<OAuthTokenRecord, 'id' | 'api_key_id'>>();
      if (!grant) return false;
      await db.batch([
        db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(now, grant.id),
        db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(now, grant.api_key_id),
      ]);
      return true;
    },
  };
}
