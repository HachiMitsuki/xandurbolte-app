import { it, expect } from 'vitest';
import fixtures from './fixtures/request-prompts.json';
import { buildRequestPrompt } from '../src/server/claude-service';
import { isRequestEffort, isRequestModel, type ClaudeRequest } from '../src/shared/claude-requests';

it.each(fixtures)('依頼文の見本と一致する $name', ({ input, prompt }) => {
  if (!isRequestModel(input.model) || (input.effort !== null && !isRequestEffort(input.effort))) throw new Error('見本のモデルか effort が不正です');
  const request: ClaudeRequest = {
    id: input.id, user_id: 'owner', goal_id: input.goal_id, machine_id: 'pc', target: 'machine',
    text: input.text, model: input.model, effort: input.effort, requested_by: input.requested_by, requested_via: 'app', status: 'running',
    pending_text: input.reply_text, pending_by: null, pending_via: null, claude_session_id: input.session, check_command: input.check_command,
    signed_request: null, signed_reply: null, check_status: null, check_output: null, check_attempts: 0, box: 0,
    lease_until: null, stale_notified_at: null, result: null, error: null, created_at: '', updated_at: '', started_at: null, finished_at: null,
  };
  expect(buildRequestPrompt(request, input.machine_name, input.goal_title, input.team)).toBe(prompt);
});
