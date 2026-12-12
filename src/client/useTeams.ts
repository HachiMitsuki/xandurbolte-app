import { useCallback, useEffect, useRef, useState } from 'react';
import type { TeamListItem } from '../shared/teams';
import { ApiError, teamApi } from './api';

// 自分が入っているグループの一覧。ログインしたときに 1 回読み、グループを作る・入る・抜ける・名前を変えるなどの操作の後だけ読み直す。
// 自動の読み直しはしない（D1 の読み取りを増やさないため）。
export function useTeams(userId: string | undefined) {
  const [teams, setTeams] = useState<TeamListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const request = useRef(0);
  const refresh = useCallback(async (): Promise<TeamListItem[]> => {
    if (!userId) return [];
    const number = ++request.current;
    setLoading(true); setError('');
    try {
      const data = await teamApi.list();
      if (number === request.current) setTeams(data.teams);
      return data.teams;
    } catch (cause) {
      if (number === request.current) setError(cause instanceof ApiError ? cause.message : 'グループの一覧を読み込めませんでした。');
      throw cause;
    } finally { if (number === request.current) setLoading(false); }
  }, [userId]);
  useEffect(() => {
    setTeams([]);
    void refresh().catch(() => {});
    return () => { request.current++; };
  }, [refresh]);
  // チャットを読んだ・送ったときに、一覧の未読のしるしを手元で合わせる（一覧は読み直さない）。
  const markRead = useCallback((teamId: string, lastSeq: number, readSeq: number) => {
    setTeams((current) => current.map((team) => team.id === teamId
      ? { ...team, last_message_seq: Math.max(team.last_message_seq, lastSeq), last_read_seq: Math.max(team.last_read_seq, readSeq) } : team));
  }, []);
  return { teams, loading, error, refresh, markRead };
}

export type TeamsState = ReturnType<typeof useTeams>;
