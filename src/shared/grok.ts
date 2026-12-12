export type GrokQuestionStatus = 'running' | 'done' | 'failed';

export interface GrokCitation { url: string; title: string | null }

export interface GrokQuestion {
  id: string;
  user_id: string;
  question: string;
  x_handles: string[] | null;
  from_date: string | null;
  to_date: string | null;
  model: string;
  via: 'api' | 'bot';
  requested_by: string;
  status: GrokQuestionStatus;
  answer: string | null;
  citations: GrokCitation[];
  error: string | null;
  posts_fetched: number | null;
  cost_usd_ticks: number | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export const grokStatusLabels: Record<GrokQuestionStatus, string> = {
  running: '調べている', done: '終わった', failed: '失敗',
};
