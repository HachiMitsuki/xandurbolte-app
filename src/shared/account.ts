export interface AccountDeletionInfo {
  counts: {
    goals: number; comments: number; messages: number; requests: number;
    machines: number; keys: number; passkeys: number;
    sole_teams: { id: string; name: string }[];
  };
  blocking_teams: { id: string; name: string; members: number }[];
  running_requests: number;
}
