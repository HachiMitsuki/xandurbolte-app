import { useCallback, useEffect, useRef, useState } from 'react';
import type { TodayTodo } from '../shared/today';
import { ApiError, todayApi } from './api';

export function useTodayTodos(userId: string | undefined) {
  const [todos, setTodos] = useState<TodayTodo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const request = useRef(0);
  const refresh = useCallback(async () => {
    if (!userId) return;
    const number = ++request.current;
    setLoading(true); setError('');
    try {
      const data = await todayApi.list();
      if (number === request.current) setTodos(data.todos);
    } catch (cause) {
      if (number === request.current) setError(cause instanceof ApiError ? cause.message : '今日のToDoを読み込めませんでした。');
      throw cause;
    } finally { if (number === request.current) setLoading(false); }
  }, [userId]);
  useEffect(() => {
    setTodos([]);
    void refresh().catch(() => {});
    return () => { request.current++; };
  }, [refresh]);
  return { todos, loading, error, refresh };
}

export type TodayState = ReturnType<typeof useTodayTodos>;
