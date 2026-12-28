import { boardItem, type BoardRow } from '../request-board';
import { legacyRequestModel, offerCutoff, signingDraft } from './signing';
import type { SignerOffer } from '../../shared/request-signing';
import type { D1Database } from '@cloudflare/workers-types';
import { anyMachineLabel, boardLimit, boardStatuses, freeMachineWindowMinutes, isLegacyReply, overviewRequestsMax, requestLeaseMinutes, signingVia, type Machine, type ClaudeRequest, type ClaudeRequestView, type FinishRequest, type OpenRequest, type RequestEvent, type RequestEventKind } from '../../shared/claude-requests';
import type { GoalComment } from '../../shared/goals';
import type { MachineRecord, Stores } from './types';
import { visibilityFromSeeds } from './goals-d1';
import { requestEventPage } from './request-events';

/** ISO の時刻に分を足す（負なら引く）。 */
export const addMinutes = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60000).toISOString();
/** 「生きている」知らせで一度に延ばせる依頼の数（受け取り役の上限 3 件より十分大きい）。 */
export const heartbeatIdsMax = 20;
/** 結果を返したときの知らせの種類。確かめが 2 回とも通らなかったときは failed の代わりに check_failed（段 4）。 */
export const finishEventKind = (data: FinishRequest): RequestEventKind => data.check?.status === 'failed' ? 'check_failed' : data.status;

// 個人の見え方（visibilityFromSeeds の visible）はそのままにして、メンバーのグループのゴールを UNION で足した allowed を作る。
// グループの部分は、種のゴールから所属・グループを主キーで1行ずつ確かめ、同じグループの親だけを主キーでたどる。
// bind は 種の引数、所有者、所有者（ここまで個人）、所有者（グループの所属）の順。write なら書ける人以上だけ。
export function requestVisibility(seedSql: string, write: boolean): string {
  return `${visibilityFromSeeds(seedSql)}, team_ancestors(goal_id, team_id, id, parent_id) AS (
    SELECT s.id, tg.team_id, tg.id, tg.parent_id FROM seeds s CROSS JOIN goals tg CROSS JOIN team_members tm CROSS JOIN teams tt
    WHERE tg.id = s.id AND tg.team_id IS NOT NULL AND tg.deleted_at IS NULL
      AND tm.team_id = tg.team_id AND tm.user_id = ?${write ? " AND tm.role IN ('admin', 'editor')" : ''}
      AND tt.id = tg.team_id AND tt.deleted_at IS NULL
    UNION
    SELECT a.goal_id, a.team_id, tg.id, tg.parent_id FROM team_ancestors a CROSS JOIN goals tg
    WHERE tg.id = a.parent_id AND tg.team_id = a.team_id AND tg.deleted_at IS NULL
  ), allowed(id) AS (SELECT id FROM visible UNION SELECT goal_id FROM team_ancestors WHERE parent_id IS NULL)`;
}
// isVouchable と同じ条件。見回りと通知では、さらに受け取り役が最後に送った設定を見る。
const vouchable = `r.status = 'signing' AND r.target = 'machine' AND r.box = 0 AND r.check_command IS NULL
  AND r.model IS NOT NULL AND r.signed_request IS NULL
  AND CASE WHEN r.pending_text IS NULL THEN r.requested_via ELSE r.pending_via END = 'ai'`;
export const acceptsVouch = `${vouchable} AND g.team_id IS NULL AND m.vouch = 1`;

const countRecent = "SELECT COUNT(*) AS n FROM claude_requests WHERE user_id = ? AND created_at > ? AND requested_via <> 'auto'";
const requestSeed = 'SELECT goal_id FROM claude_requests WHERE id = ? AND user_id = ?';

export function createD1ClaudeStores(db: D1Database): Pick<Stores, 'signing' | 'machines' | 'machineConnectCodes' | 'claudeRequests' | 'requestEvents'> {
  const seenWithComment = (id: string, comment: GoalComment) =>
    db.prepare(`UPDATE request_events SET seen_at = ? WHERE request_id = ? AND user_id = ? AND seen_at IS NULL
      AND EXISTS (SELECT 1 FROM goal_comments WHERE id = ?)`).bind(comment.created_at, id, comment.user_id, comment.id);
  // These statements immediately follow a conditional write in the same D1 batch.
  // A losing concurrent writer cannot add a comment or change the AI stamp.
  const commentStatements = (comment: GoalComment, brief?: string) => [
    // 判定の直後に個人からグループへ移っても、全文を共有しない。
    db.prepare(`INSERT INTO goal_comments (id, goal_id, user_id, text, created_at, deleted_at, ai_name)
      SELECT ?, ?, ?, ${brief ? 'CASE WHEN EXISTS (SELECT 1 FROM goals WHERE id = ? AND team_id IS NULL) THEN ? ELSE ? END' : '?'}, ?, NULL, ? WHERE changes() = 1`)
      .bind(comment.id, comment.goal_id, comment.user_id, ...(brief ? [comment.goal_id, comment.text, brief] : [comment.text]), comment.created_at, comment.ai_name),
    db.prepare(`UPDATE goals SET last_ai_at = ?, last_ai_name = ?, updated_at = ?
      WHERE id = ? AND user_id = ? AND team_id IS NULL AND ? IS NOT NULL AND EXISTS (SELECT 1 FROM goal_comments WHERE id = ?)`)
      .bind(comment.created_at, comment.ai_name, comment.created_at, comment.goal_id, comment.user_id, comment.ai_name, comment.id),
    // グループのゴールは AI の印だけを付ける（最後に直した人・更新時刻は変えない）。コメントが保存できたときだけ効く。
    db.prepare(`UPDATE goals SET last_ai_at = ?, last_ai_name = ?
      WHERE id = ? AND team_id IS NOT NULL AND ? IS NOT NULL AND EXISTS (SELECT 1 FROM goal_comments WHERE id = ?)`)
      .bind(comment.created_at, comment.ai_name, comment.goal_id, comment.ai_name, comment.id),
  ];
  // 設定の読み取り、状態の変更、コメント、知らせを同じ batch で行う。
  const initialStatus = "(SELECT CASE WHEN signing_required = 1 THEN 'signing' ELSE 'queued' END FROM users WHERE id = ?)";
  const signingEvent = (id: string, comment: GoalComment) =>
    db.prepare(`INSERT INTO request_events (user_id, request_id, goal_id, machine_id, kind, summary, created_at)
      SELECT r.user_id, r.id, r.goal_id, r.machine_id, 'signing', '署名待ち: ' || g.title, ?
      FROM claude_requests r JOIN goals g ON g.id = r.goal_id
      WHERE r.id = ? AND r.status = 'signing' AND EXISTS (SELECT 1 FROM goal_comments WHERE id = ?)`)
      .bind(comment.created_at, id, comment.id);
  return {
    signing: {
      async required(userId) {
        const row = await db.prepare('SELECT signing_required FROM users WHERE id = ?').bind(userId).first<{ signing_required: number }>();
        return row?.signing_required === 1;
      },
      async setRequired(userId, required) {
        await db.prepare('UPDATE users SET signing_required = ? WHERE id = ?').bind(required ? 1 : 0, userId).run();
      },
      async addOffer(userId, offer) {
        await db.batch([
          db.prepare('INSERT INTO signer_offers (id, user_id, name, kty, n, e, key_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .bind(offer.id, userId, offer.name, offer.kty, offer.n, offer.e, offer.key_id, offer.created_at),
          db.prepare(`DELETE FROM signer_offers WHERE user_id = ? AND id NOT IN
            (SELECT id FROM signer_offers WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10)`).bind(userId, userId),
        ]);
      },
      async offers(userId, now) {
        const cutoff = offerCutoff(now);
        await db.prepare('DELETE FROM signer_offers WHERE user_id = ? AND created_at <= ?').bind(userId, cutoff).run();
        return (await db.prepare(`SELECT id, name, kty, n, e, key_id, created_at FROM signer_offers
          WHERE user_id = ? AND created_at > ? ORDER BY created_at DESC, rowid DESC`).bind(userId, cutoff).all<SignerOffer>()).results;
      },
      async deleteOffer(userId, id) {
        return (await db.prepare('DELETE FROM signer_offers WHERE user_id = ? AND id = ?').bind(userId, id).run()).meta.changes === 1;
      },
      async drafts(userId) {
        const visibility = requestVisibility("SELECT DISTINCT goal_id FROM claude_requests WHERE user_id = ? AND status = 'signing'", true);
        const rows = (await db.prepare(`${visibility} SELECT r.*, m.name AS machine_name, g.title AS goal_title, g.team_id, t.name AS team_name
          FROM claude_requests r JOIN allowed a ON a.id = r.goal_id JOIN goals g ON g.id = r.goal_id
          JOIN machines m ON m.id = r.machine_id LEFT JOIN teams t ON t.id = g.team_id
          WHERE r.user_id = ? AND r.status = 'signing' ORDER BY r.updated_at DESC, r.rowid DESC LIMIT 50`)
          .bind(userId, userId, userId, userId, userId)
          .all<ClaudeRequestView & { goal_title: string; team_id: string | null; team_name: string }>()).results;
        return rows.map((r) => signingDraft(r, r.machine_name, r.goal_title, r.team_id ? { id: r.team_id, name: r.team_name } : null));
      },
      async accept(r, signed, comment) {
        // 署名の無い元の依頼への返事は、まとめて署名した 1 件を両方の欄に入れる（ClaudeRequest の signed_reply の説明）。
        // モデルの欄が空の依頼は、署名したモデルも入れる（空のままだと、次の返事の下書きを端末が断る）。
        const legacy = isLegacyReply(r);
        const columns = r.pending_text === null ? ['signed_request'] : legacy ? ['signed_request', 'signed_reply'] : ['signed_reply'];
        const envelope = JSON.stringify(signed);
        const user = r.user_id;
        const results = await db.batch([
          db.prepare(`${requestVisibility(requestSeed, true)} UPDATE claude_requests SET ${columns.map((column) => column + ' = ?').join(', ')},
            ${legacy ? `model = COALESCE(model, '${legacyRequestModel}'),` : ''} status = 'queued', updated_at = ?
            WHERE id = ? AND user_id = ? AND status = 'signing' AND pending_text IS ? AND updated_at = ?
            AND goal_id IN (SELECT id FROM allowed)`)
            .bind(r.id, user, user, user, user, ...columns.map(() => envelope), comment.created_at, r.id, user, r.pending_text, r.updated_at),
          ...commentStatements(comment),
          seenWithComment(r.id, comment),
        ]);
        return results[0]!.meta.changes === 1;
      },
    },
    machineConnectCodes: {
      async issue(code, now) {
        // 使える鍵を全部取り消してから入れる。1 回の batch なので、途中で止まっても鍵が 2 本生きることはない。
        await db.batch([
          db.prepare(`UPDATE machine_connect_codes SET revoked_at = ?
            WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`).bind(now, code.user_id, now),
          db.prepare(`INSERT INTO machine_connect_codes (id, user_id, token_hash, goal_id, created_at, expires_at, used_at, machine_id, announced_at, revoked_at)
            VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`)
            .bind(code.id, code.user_id, code.token_hash, code.goal_id, code.created_at, code.expires_at),
        ]);
      },
      async ownerEmail(tokenHash, now) {
        const row = await db.prepare(`SELECT u.email FROM machine_connect_codes c JOIN users u ON u.id = c.user_id
          WHERE c.token_hash = ? AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at > ?`)
          .bind(tokenHash, now).first<{ email: string }>();
        return row?.email ?? null;
      },
      async redeem(tokenHash, machine, now, limit = 0) {
        // 使える鍵で、同じ名前のパソコンが無いときだけ、パソコンを足す（1 文目）。足せたときだけ同じ batch の 2 文目で鍵を消費する。
        // 同時に 2 回引き換えても、used_at IS NULL の条件で 1 回だけ通る。同じ名前があるときは何も変えない（鍵は残る）。
        const results = await db.batch([
          db.prepare(`INSERT INTO machines (id, user_id, name, key_hash, created_at, paused)
            SELECT ?, c.user_id, ?, ?, ?, 0 FROM machine_connect_codes c
            WHERE c.token_hash = ? AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at > ?
            AND (? = 0 OR (SELECT COUNT(*) FROM machines WHERE user_id = c.user_id AND revoked_at IS NULL) < ?)
            AND NOT EXISTS (SELECT 1 FROM machines m WHERE m.user_id = c.user_id AND m.name = ?)`)
            .bind(machine.id, machine.name, machine.key_hash, machine.created_at, tokenHash, now, limit, limit, machine.name),
          db.prepare(`UPDATE machine_connect_codes SET used_at = ?, machine_id = ?
            WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND changes() = 1`)
            .bind(now, machine.id, tokenHash, now),
        ]);
        if (results[0]!.meta.changes === 1) return 'created';
        const usable = await db.prepare(`SELECT
          (? > 0 AND (SELECT COUNT(*) FROM machines WHERE user_id = c.user_id AND revoked_at IS NULL) >= ?) AS limited
          FROM machine_connect_codes c WHERE c.token_hash = ? AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at > ?`)
          .bind(limit, limit, tokenHash, now).first<{ limited: number }>();
        return !usable ? 'invalid' : usable.limited ? 'limited' : 'duplicate';
      },
      async takeAnnouncement(machineId, now) {
        // 毎回の受け取りで呼ばれるので、まず読むだけで確かめ、お知らせが残っているときだけ書く。
        const row = await db.prepare(`SELECT id, goal_id FROM machine_connect_codes
          WHERE machine_id = ? AND goal_id IS NOT NULL AND announced_at IS NULL`).bind(machineId).first<{ id: string; goal_id: string }>();
        if (!row) return null;
        const taken = (await db.prepare('UPDATE machine_connect_codes SET announced_at = ? WHERE id = ? AND announced_at IS NULL')
          .bind(now, row.id).run()).meta.changes === 1;
        return taken ? { goal_id: row.goal_id, code_id: row.id } : null;
      },
      async setTestRequest(codeId, requestId) {
        await db.prepare('UPDATE machine_connect_codes SET test_request_id = ? WHERE id = ?').bind(requestId, codeId).run();
      },
      // 依頼が終わるたびに呼ばれる。索引（test_request_id）で 1 行だけ引く。
      findByTestRequest: (requestId) => db.prepare('SELECT user_id, goal_id FROM machine_connect_codes WHERE test_request_id = ? AND goal_id IS NOT NULL LIMIT 1')
        .bind(requestId).first<{ user_id: string; goal_id: string }>(),
      async statusForGoal(userId, goalId, now) {
        const code = await db.prepare(`SELECT expires_at FROM machine_connect_codes
          WHERE user_id = ? AND goal_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
          ORDER BY created_at DESC, id DESC LIMIT 1`).bind(userId, goalId, now).first<{ expires_at: string }>();
        const used = await db.prepare(`SELECT c.id AS code_id, c.test_request_id, c.used_at, m.id AS machine_id, m.name, m.last_seen_at, m.paused, m.revoked_at
          FROM machine_connect_codes c JOIN machines m ON m.id = c.machine_id
          WHERE c.user_id = ? AND c.goal_id = ? AND c.used_at IS NOT NULL
          ORDER BY c.used_at DESC, c.id DESC LIMIT 1`).bind(userId, goalId).first<{ code_id: string; test_request_id: string | null; used_at: string;
          machine_id: string; name: string; last_seen_at: string | null; paused: 0 | 1; revoked_at: string | null }>();
        const live = used && used.revoked_at === null ? used : null;
        return { code_expires_at: code?.expires_at ?? null, code_id: live?.code_id ?? null, test_request_id: live?.test_request_id ?? null,
          machine: live ? { id: live.machine_id, name: live.name, last_seen_at: live.last_seen_at, added_at: live.used_at, paused: live.paused } : null };
      },
    },
    machines: {
      async listActive(userId) {
        return (await db.prepare(`SELECT id, name, created_at, last_seen_at, paused, revoked_at, running_count, capacity, box, vouch FROM machines
          WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at, id`).bind(userId).all<Machine>()).results;
      },
      find: (userId, id) => db.prepare('SELECT * FROM machines WHERE user_id = ? AND id = ?').bind(userId, id).first<MachineRecord>(),
      findActiveByHash: (hash) => db.prepare(`SELECT * FROM machines m WHERE m.key_hash = ? AND m.revoked_at IS NULL
        AND (m.created_by_key_id IS NULL OR EXISTS (SELECT 1 FROM api_keys k
          WHERE k.id = m.created_by_key_id AND k.user_id = m.user_id AND k.revoked_at IS NULL))`).bind(hash).first<MachineRecord>(),
      async create(machine, limit = 0) {
        return (await db.prepare(`INSERT INTO machines (id, user_id, name, key_hash, created_at, paused, created_by_key_id)
          SELECT ?, ?, ?, ?, ?, 0, ?
          WHERE ? = 0 OR (SELECT COUNT(*) FROM machines WHERE user_id = ? AND revoked_at IS NULL) < ?
          ON CONFLICT(user_id, name) DO NOTHING`)
          .bind(machine.id, machine.user_id, machine.name, machine.key_hash, machine.created_at, machine.created_by_key_id ?? null, limit, machine.user_id, limit).run()).meta.changes === 1;
      },
      async touch(id, now, load = null) {
        await db.prepare(`UPDATE machines SET last_seen_at = ?, running_count = COALESCE(?, running_count), capacity = COALESCE(?, capacity), box = ?, vouch = ?
          WHERE id = ? AND revoked_at IS NULL`).bind(now, load?.running ?? null, load?.capacity ?? null, load?.box ? 1 : 0, load?.vouch ? 1 : 0, id).run();
      },
      async keepGuard(id, key, at) {
        await db.prepare('UPDATE machines SET guard_key = ?, guard_at = ? WHERE id = ? AND guard_key IS NULL AND (guard_at IS NULL OR guard_at < ?) AND revoked_at IS NULL')
          .bind(key, at, id, at).run();
        return (await db.prepare('SELECT guard_key FROM machines WHERE id = ?').bind(id).first<{ guard_key: string | null }>())?.guard_key ?? null;
      },
      async releaseGuard(id, key, at) {
        await db.prepare('UPDATE machines SET guard_key = NULL, guard_at = ? WHERE id = ? AND guard_key = ? AND (guard_at IS NULL OR guard_at < ?)').bind(at, id, key, at).run();
      },
      async hasGuard(userId) {
        return !!await db.prepare('SELECT 1 AS found FROM machines WHERE user_id = ? AND guard_key IS NOT NULL LIMIT 1').bind(userId).first();
      },
      async pause(userId, id, paused) {
        return (await db.prepare('UPDATE machines SET paused = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL')
          .bind(paused, userId, id).run()).meta.changes === 1;
      },
      async revoke(userId, id, now) {
        const results = await db.batch([
          db.prepare('UPDATE machines SET revoked_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL')
            .bind(now, userId, id),
          db.prepare(`UPDATE api_keys SET revoked_at = ?
            WHERE user_id = ? AND machine_id = ? AND revoked_at IS NULL AND changes() = 1`)
            .bind(now, userId, id),
        ]);
        return results[0]!.meta.changes === 1;
      },
    },
    claudeRequests: {
      async listVisible(userId, goalId) {
        const visibility = requestVisibility(goalId === undefined
          ? 'SELECT DISTINCT goal_id FROM claude_requests WHERE user_id = ?' : 'SELECT ?', false);
        // 「どれでも」でまだ取られていない依頼は、仮のパソコンの名前でなく「どれでも」と出す。
        return (await db.prepare(`${visibility} SELECT r.*, CASE WHEN r.target = 'any' THEN ? ELSE m.name END AS machine_name FROM claude_requests r
          JOIN allowed v ON v.id = r.goal_id JOIN machines m ON m.id = r.machine_id
          WHERE r.user_id = ? AND (? IS NULL OR r.goal_id = ?) ORDER BY r.created_at DESC, r.id DESC LIMIT ?`)
          .bind(goalId ?? userId, userId, userId, userId, anyMachineLabel, userId, goalId ?? null, goalId ?? null, goalId === undefined ? 20 : -1).all<ClaudeRequestView>()).results;
      },
      async listBoard(userId) {
        const states = "('signing', 'waiting', 'running', 'queued')";
        const visibility = requestVisibility(`SELECT DISTINCT goal_id FROM claude_requests WHERE user_id = ? AND status IN ${states}`, false);
        // 本文は件数・順位を決めた後で、表示する分だけ読む。並びは署名の下書き（drafts）と同じ。
        // 署名待ち・返事待ちは、署名と返事ができる物だけ（グループで「見るだけ」になった人の分は、押しても進められない）。
        const rows = (await db.prepare(`${visibility}, ranked AS (
          SELECT r.id, ROW_NUMBER() OVER (PARTITION BY r.status ORDER BY r.updated_at DESC, r.rowid DESC) AS pos,
            COUNT(*) OVER (PARTITION BY r.status) AS total
          FROM claude_requests r JOIN allowed v ON v.id = r.goal_id JOIN goals g ON g.id = r.goal_id WHERE r.user_id = ? AND r.status IN ${states}
            AND (r.status IN ('running', 'queued') OR g.team_id IS NULL OR EXISTS (SELECT 1 FROM team_members tm
              WHERE tm.team_id = g.team_id AND tm.user_id = r.user_id AND tm.role IN ('admin', 'editor')))
        ) SELECT r.*, m.name AS machine_name, g.title AS goal_title, g.team_id, p.total
          FROM ranked p JOIN claude_requests r ON r.id = p.id JOIN goals g ON g.id = r.goal_id JOIN machines m ON m.id = r.machine_id
          WHERE p.pos <= ? ORDER BY p.pos`).bind(userId, userId, userId, userId, userId, boardLimit)
          .all<BoardRow & { status: typeof boardStatuses[number]; total: number }>()).results;
        const counts = { signing: 0, waiting: 0, running: 0, queued: 0 };
        for (const row of rows) counts[row.status] = row.total;
        return { counts, requests: boardStatuses.flatMap((status) => rows.filter((r) => r.status === status).map((r) => boardItem(r, status))) };
      },
      async listOpen(userId) {
        // 種は待ち・動いている依頼のゴールだけ（終わった依頼が増えても読む行は増えない）。
        const visibility = requestVisibility("SELECT DISTINCT goal_id FROM claude_requests WHERE user_id = ? AND status IN ('queued', 'running')", false);
        const rows = (await db.prepare(`${visibility} SELECT r.id, r.goal_id, g.title AS goal_title, r.machine_id,
          CASE WHEN r.target = 'any' THEN ? ELSE m.name END AS machine_name, r.target, r.status, r.model, r.effort,
          CASE WHEN r.pending_text IS NULL THEN 0 ELSE 1 END AS is_reply, r.created_at, r.updated_at, r.started_at, r.lease_until
          FROM claude_requests r JOIN allowed v ON v.id = r.goal_id JOIN goals g ON g.id = r.goal_id JOIN machines m ON m.id = r.machine_id
          WHERE r.user_id = ? AND r.status IN ('queued', 'running') ORDER BY r.created_at, r.id LIMIT ?`)
          .bind(userId, userId, userId, userId, anyMachineLabel, userId, overviewRequestsMax).all<Omit<OpenRequest, 'is_reply'> & { is_reply: number }>()).results;
        return rows.map((row) => ({ ...row, is_reply: row.is_reply === 1 }));
      },
      async listSigning(userId) {
        const visibility = requestVisibility("SELECT DISTINCT goal_id FROM claude_requests WHERE user_id = ? AND status = 'signing'", true);
        const rows = await db.prepare(`${visibility} SELECT r.id, CASE WHEN r.target = 'any' THEN ? ELSE m.name END AS machine_name,
          CASE WHEN r.pending_text IS NULL THEN r.requested_via ELSE r.pending_via END AS via,
          r.pending_text IS NOT NULL AS is_reply, r.updated_at, (${acceptsVouch}) AS vouch
          FROM claude_requests r JOIN allowed v ON v.id = r.goal_id JOIN goals g ON g.id = r.goal_id JOIN machines m ON m.id = r.machine_id
          WHERE r.user_id = ? AND r.status = 'signing' ORDER BY r.updated_at, r.id LIMIT ?`)
          .bind(userId, userId, userId, userId, anyMachineLabel, userId, overviewRequestsMax)
          .all<{ id: string; machine_name: string; updated_at: string; is_reply: number; via: ClaudeRequest['pending_via']; vouch: number }>();
        return rows.results.map((row) => ({ ...row, is_reply: row.is_reply === 1, via: signingVia(row.via), vouch: row.vouch === 1 }));
      },
      findVisible: (userId, id) => db.prepare(`${requestVisibility(requestSeed, false)} SELECT r.* FROM claude_requests r JOIN allowed v ON v.id = r.goal_id
        WHERE r.user_id = ? AND r.id = ?`).bind(id, userId, userId, userId, userId, userId, id).first<ClaudeRequest>(),
      async countCreatedSince(userId, since) {
        return (await db.prepare(countRecent).bind(userId, since).first<{ n: number }>())!.n;
      },
      async create(request, comment, quota) {
        // 同時に届いた依頼も、書き込む時点で上限を守る。
        const results = await db.batch([
          db.prepare(`${requestVisibility('SELECT ?', true)} INSERT INTO claude_requests (id, user_id, goal_id, machine_id, target, text, model, effort, requested_by, requested_via, status, created_at, updated_at, check_command, box)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${request.box === 1 ? "'queued'" : initialStatus}, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM allowed WHERE id = ?)
            AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND user_id = ? AND paused = 0 AND revoked_at IS NULL)
            ${quota ? `AND (${countRecent}) < ?` : ''}`)
            .bind(request.goal_id, request.user_id, request.user_id, request.user_id, request.id, request.user_id, request.goal_id, request.machine_id, request.target, request.text,
              request.model, request.effort, request.requested_by, request.requested_via, ...(request.box === 1 ? [] : [request.user_id]), request.created_at, request.updated_at, request.check_command, request.box, request.goal_id, request.machine_id, request.user_id,
              ...(quota ? [request.user_id, quota.since, quota.limit] : [])),
          ...commentStatements(comment),
          signingEvent(request.id, comment),
        ]);
        return results[0]!.meta.changes === 1;
      },
      async reply(userId, id, text, by, comment) {
        const results = await db.batch([
          // 署名を求めるときは、署名の無い古い依頼への返事も署名待ちにする（元の依頼とまとめて署名する。docs §2・isLegacyReply）。
          // 返事を書いた人と口は依頼した人と別に残す（本人の依頼に AI が返事を書いたとき、署名の画面が本人の文と出さないように）。
          db.prepare(`${requestVisibility(requestSeed, true)} UPDATE claude_requests SET pending_text = ?, pending_by = ?, pending_via = ?,
            status = CASE WHEN box = 1 THEN 'queued' ELSE ${initialStatus} END, updated_at = ?,
            signed_reply = NULL, lease_until = NULL, stale_notified_at = NULL,
            started_at = NULL, finished_at = NULL WHERE id = ? AND user_id = ? AND status IN ('waiting', 'done')
            AND goal_id IN (SELECT id FROM allowed) AND machine_id IN
            (SELECT id FROM machines WHERE user_id = ? AND paused = 0 AND revoked_at IS NULL)`)
            .bind(id, userId, userId, userId, userId, text, by.name, by.via, userId, comment.created_at, id, userId, userId),
          ...commentStatements(comment),
          seenWithComment(id, comment),
          signingEvent(id, comment),
        ]);
        return results[0]!.meta.changes === 1;
      },
      async close(userId, id, comment) {
        const results = await db.batch([
          db.prepare(`${requestVisibility(requestSeed, true)} UPDATE claude_requests SET status = 'done', updated_at = ?, finished_at = ?
            WHERE id = ? AND user_id = ? AND status = 'waiting' AND goal_id IN (SELECT id FROM allowed)`)
            .bind(id, userId, userId, userId, userId, comment.created_at, comment.created_at, id, userId),
          ...commentStatements(comment),
          seenWithComment(id, comment),
        ]);
        return results[0]!.meta.changes === 1;
      },
      async cancel(userId, id, now) {
        return (await db.prepare(`${requestVisibility(requestSeed, false)} UPDATE claude_requests SET
          status = CASE WHEN status = 'signing' AND pending_text IS NOT NULL THEN 'waiting' ELSE 'canceled' END,
          updated_at = ?, finished_at = CASE WHEN status = 'signing' AND pending_text IS NOT NULL THEN NULL ELSE ? END,
          pending_text = CASE WHEN status = 'signing' THEN NULL ELSE pending_text END,
          pending_by = CASE WHEN status = 'signing' THEN NULL ELSE pending_by END,
          pending_via = CASE WHEN status = 'signing' THEN NULL ELSE pending_via END
          WHERE id = ? AND user_id = ? AND status IN ('queued','signing') AND goal_id IN (SELECT id FROM allowed)`)
          .bind(id, userId, userId, userId, userId, now, now, id, userId).run()).meta.changes === 1;
      },
      // グループのゴールの依頼は、頼んだ人が今も書ける人以上のときだけ受け取る。
      // 名指しの依頼を先に、次に「どれでも」の依頼。「どれでも」は、自分が動かしていて、ほかに空いているパソコンがあれば譲る。
      // 条件付きの 1 文（status = 'queued'）なので、2 台が同じ依頼を取ることはない（負けた側は 0 行）。
      // アカウント全体の上限（段 3 の 3 件）は 2026-12-18 に外した（理由は shared/claude-requests.ts の freeMachineWindowMinutes の下）。
      async claim(machine, now, load = null) {
        const me = machine.id, user = machine.user_id;
        const lease = load ? addMinutes(now, requestLeaseMinutes) : null;
        const claimed = await db.prepare(`${requestVisibility(
            "SELECT DISTINCT goal_id FROM claude_requests WHERE user_id = ? AND status = 'queued' AND ((target = 'machine' AND machine_id = ?) OR target = 'any')", true,
          )} UPDATE claude_requests
            SET status = 'running', machine_id = ?, target = 'machine', started_at = ?, updated_at = ?, finished_at = NULL,
              lease_until = ?, stale_notified_at = NULL
            WHERE id = (SELECT id FROM claude_requests WHERE user_id = ? AND status = 'queued' AND goal_id IN (SELECT id FROM allowed)
                AND (box = 0 OR ? = 1)
                AND ((target = 'machine' AND machine_id = ?) OR (target = 'any' AND (? = 0 OR NOT EXISTS (
                  SELECT 1 FROM machines o WHERE o.user_id = ? AND o.id <> ? AND o.paused = 0 AND o.revoked_at IS NULL
                    AND o.running_count = 0 AND o.last_seen_at > ? AND (claude_requests.box = 0 OR o.box = 1)))))
              ORDER BY target = 'machine' DESC, created_at, id LIMIT 1)
            AND status = 'queued' AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND paused = 0 AND revoked_at IS NULL)
            RETURNING *`).bind(user, me, user, user, user, me, now, now, lease, user, load?.box ? 1 : 0, me, load?.running ?? 0, user, me,
            addMinutes(now, -freeMachineWindowMinutes), me)
          .first<ClaudeRequest>();
        // 取れたら件数を 1 足す（次の知らせまでの間、ほかのパソコンから「空いている」と見えないように）。古い受け取り役は件数を書かない。
        // 件数は譲り合いの目安なので、取り出しと別の書き込みでよい（次の知らせで受け取り役の本当の件数に戻る）。
        if (claimed && load) await db.prepare('UPDATE machines SET running_count = MIN(running_count + 1, 99) WHERE id = ?').bind(me).run();
        return claimed;
      },
      async claimVouched(machine, id, updatedAt, comment, now, load) {
        const user = machine.user_id;
        const [result] = await db.batch<ClaudeRequest>([
          db.prepare(`${requestVisibility(requestSeed, true)} UPDATE claude_requests AS r SET status = 'running',
            started_at = ?, updated_at = ?, finished_at = NULL, lease_until = ?, stale_notified_at = NULL
            WHERE r.id = ? AND r.user_id = ? AND r.machine_id = ? AND r.updated_at = ? AND ${vouchable}
              AND r.goal_id IN (SELECT g.id FROM goals g JOIN allowed a ON a.id = g.id WHERE g.team_id IS NULL)
              AND EXISTS (SELECT 1 FROM machines WHERE id = r.machine_id AND user_id = r.user_id AND paused = 0 AND revoked_at IS NULL)
            RETURNING *`).bind(id, user, user, user, user, now, now, addMinutes(now, requestLeaseMinutes), id, user, machine.id, updatedAt),
          ...commentStatements(comment),
          seenWithComment(id, comment),
        ]);
        const claimed = result!.results[0] ?? null;
        if (claimed && load) await db.prepare('UPDATE machines SET running_count = MIN(running_count + 1, 99) WHERE id = ?').bind(machine.id).run();
        return claimed;
      },
      // 期限は、そのパソコンが今も持っている動いている依頼にだけ延ばす（古い受け取り役が取った期限なしの依頼にも付く）。
      async heartbeat(machine, ids, now) {
        const unique = [...new Set(ids)].slice(0, heartbeatIdsMax);
        if (!unique.length) return 0;
        return (await db.prepare(`UPDATE claude_requests SET lease_until = ?, stale_notified_at = NULL
          WHERE user_id = ? AND machine_id = ? AND status = 'running' AND id IN (${unique.map(() => '?').join(', ')})
          AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND revoked_at IS NULL)`)
          .bind(addMinutes(now, requestLeaseMinutes), machine.user_id, machine.id, ...unique, machine.id).run()).meta.changes;
      },
      // 結果はメンバーなら（見るだけの人になっていても）返せる。抜けた・外された・グループを消したあとは返せない。
      async finish(machine, id, data, comment, summary, brief) {
        const results = await db.batch([
          // 確かめの結果（段 4）は送られたときだけ書き換える（返事待ちなど、確かめていない回で前の結果を消さない）。
          db.prepare(`${requestVisibility(requestSeed, false)} UPDATE claude_requests SET status = ?, result = ?, claude_session_id = ?, error = ?,
            pending_text = NULL, pending_by = NULL, pending_via = NULL, updated_at = ?, finished_at = ?,
            check_status = CASE WHEN ? THEN ? ELSE check_status END, check_output = CASE WHEN ? THEN ? ELSE check_output END,
            check_attempts = CASE WHEN ? THEN ? ELSE check_attempts END
            WHERE id = ? AND machine_id = ? AND user_id = ?
            AND status = 'running' AND goal_id IN (SELECT id FROM allowed)
            AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND revoked_at IS NULL)`)
            .bind(id, machine.user_id, machine.user_id, machine.user_id, machine.user_id, data.status, data.result, data.claude_session_id, data.error,
              comment.created_at, comment.created_at, data.check ? 1 : 0, data.check?.status ?? null, data.check ? 1 : 0, data.check?.output ?? null,
              data.check ? 1 : 0, data.check?.attempts ?? 0, id, machine.id, machine.user_id, machine.id),
          ...commentStatements(comment, brief),
          // 知らせ箱に 1 件。結果のコメントが保存できたとき（＝上の条件付きの書き込みが通ったとき）だけ入る。
          // 同じ batch なので、ここで失敗すると結果もコメントも戻る（結果だけ入って知らせが無い、が起きない）。
          db.prepare(`INSERT INTO request_events (user_id, request_id, goal_id, machine_id, kind, summary, created_at)
            SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM goal_comments WHERE id = ?)`)
            .bind(machine.user_id, id, comment.goal_id, machine.id, finishEventKind(data), summary, comment.created_at, comment.id),
        ]);
        return results[0]!.meta.changes === 1;
      },
    },
    requestEvents: {
      // 条件に合う知らせを limit + 1 件だけ番号の順にたどり（索引の範囲を読むだけ）、そのゴールだけを種に見え方を確かめる。
      // 見えなくなった知らせ（グループを抜けたなど）は返さないが、番号はたどった分として last_seq に入れる。
      async list(userId, { afterSeq, unreadOnly, limit }) {
        const newest = afterSeq === null && !unreadOnly;
        // 「読んでいない物だけ」は文に直接書く（? の切り替えにすると (user_id, read_at, seq) の索引を使えず、読んだ行までたどるため）。
        const pick = `SELECT * FROM request_events WHERE user_id = ?${unreadOnly ? ' AND read_at IS NULL' : ''} AND seq > ?
          ORDER BY seq ${newest ? 'DESC' : 'ASC'} LIMIT ?`;
        const pickValues = [userId, afterSeq ?? 0, limit + 1];
        const rows = (await db.prepare(`${requestVisibility(`SELECT DISTINCT goal_id FROM (${pick})`, false)}
          SELECT e.seq, e.request_id, e.goal_id, g.title AS goal_title, m.name AS machine_name, e.kind, e.summary, e.created_at, e.read_at, e.seen_at,
            EXISTS (SELECT 1 FROM allowed a WHERE a.id = e.goal_id) AS visible
          FROM (${pick}) e LEFT JOIN goals g ON g.id = e.goal_id LEFT JOIN machines m ON m.id = e.machine_id`)
          .bind(...pickValues, userId, userId, userId, ...pickValues).all<RequestEvent & { visible: number }>()).results;
        return requestEventPage(rows.map((row) => ({ ...row, visible: row.visible === 1 })), newest, limit);
      },
      async markRead(userId, upToSeq, now) {
        return (await db.prepare('UPDATE request_events SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND seq <= ?')
          .bind(now, userId, upToSeq).run()).meta.changes;
      },
      // 入れる文と印を付ける文を 1 つの batch（1 つの書き込み）にするので、2 人が同時に読んでも 2 回入らない。
      async notifyStale(userId, now, text) {
        const results = await db.batch([
          db.prepare(`INSERT INTO request_events (user_id, request_id, goal_id, machine_id, kind, summary, created_at)
            SELECT r.user_id, r.id, r.goal_id, r.machine_id, 'stale', substr(? || m.name || ?, 1, 300), ?
            FROM claude_requests r JOIN machines m ON m.id = r.machine_id
            WHERE r.user_id = ? AND r.status = 'running' AND r.lease_until IS NOT NULL AND r.lease_until < ? AND r.stale_notified_at IS NULL
            ORDER BY r.lease_until, r.id`).bind(text.before, text.after, now, userId, now),
          db.prepare(`UPDATE claude_requests SET stale_notified_at = ?
            WHERE user_id = ? AND status = 'running' AND lease_until IS NOT NULL AND lease_until < ? AND stale_notified_at IS NULL`).bind(now, userId, now),
        ]);
        return results[0]!.meta.changes;
      },
    },
  };
}
