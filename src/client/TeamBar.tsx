import type { TeamRole } from '../shared/teams';
import { roleLabels, teamChatHash, teamHash, teamListHash, teamMinutesHash, teamSettingsHash } from './team-view';

export type TeamTab = 'goals' | 'chat' | 'minutes';
const tabs: { id: TeamTab; label: string; href: (teamId: string) => string }[] = [
  { id: 'goals', label: 'ゴール', href: (teamId) => teamHash(teamId) },
  { id: 'chat', label: 'チャット', href: teamChatHash },
  { id: 'minutes', label: '議事録', href: (teamId) => teamMinutesHash(teamId) },
];

/** グループの画面のいちばん上。グループ名・自分の権限・ゴール／チャット／議事録の切り替え・設定。 */
export function TeamBar({ teamId, teamName, role, current, unread = false }: {
  teamId: string; teamName: string; role: TeamRole | null; current: TeamTab; unread?: boolean;
}) {
  return <div className="team-bar">
    <a className="team-bar-back" href={teamListHash}>グループ</a><span aria-hidden="true">›</span>
    <strong className="team-bar-name">{teamName}</strong>
    {role && <span className="role-badge">{roleLabels[role]}</span>}
    <nav className="team-tabs" aria-label="グループの中の切り替え">
      {tabs.map((tab) => <a key={tab.id} href={tab.href(teamId)} className={`team-tab ${tab.id === current ? 'active' : ''}`}
        aria-current={tab.id === current ? 'page' : undefined}>
        {tab.label}{tab.id === 'chat' && unread && tab.id !== current && <span className="unread-dot" aria-label="未読あり" />}
      </a>)}
    </nav>
    <a className="goal-button team-bar-settings" href={teamSettingsHash(teamId)}>⚙ 設定</a>
  </div>;
}
