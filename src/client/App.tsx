import { RequestLanes } from './RequestLanes';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AuthConfig, AuthResponse, SessionUser } from '../shared/auth';
import { usageReviewText } from '../shared/terms';
import type { InvitationPeek } from '../shared/teams';
import { ApiError, authConfigApi, authRequest, connectApi, invitationApi, keyApi, passkeyApi, teamApi, updateApi } from './api';
import { getPasskey, passkeyErrorMessage, passkeySupported } from './passkey';
import { PasskeySettings } from './PasskeySettings';
import { PasswordReset } from './PasswordReset';
import { RecoveryCodeSettings } from './RecoveryCodeSettings';
import { AccountDeletion } from './AccountDeletion';
import { PasswordSettings } from './PasswordSettings';
import { NoticeInbox } from './NoticeInbox';
import { ThemeSettings } from './ThemeSettings';
import { TurnstileBox } from './TurnstileBox';
import { SigningSettings } from './SigningSettings';
import { submitSigningHash, takeSigningHash } from './desktop-signing';
import { NotificationSettings } from './NotificationSettings';
import { removeAndroidDevice, useAndroidPush } from './useAndroidPush';
import { setRequestFocus } from './request-focus';
import { GoalScreen } from './GoalScreen';
import { TodayScreen } from './TodayScreen';
import { AiScreen } from './AiScreen';
import { TeamListScreen } from './TeamListScreen';
import { TeamGoalScreen } from './TeamGoalScreen';
import { TeamChatScreen } from './TeamChatScreen';
import { TeamMinutesScreen } from './TeamMinutesScreen';
import { TeamSettingsScreen } from './TeamSettingsScreen';
import { JoinScreen } from './JoinScreen';
import { useTodayTodos } from './useTodayTodos';
import { useTeams } from './useTeams';
import { isDesktopApp } from './desktop-app';
import { SetupDialog } from './SetupDialog';
import { TermsNotice } from './TermsNotice';
import { DesktopDownload } from './DesktopDownload';
import { buildCredentials, needsTermsConsent, registerBlockedReason, restrictedConfig } from './signup-view';
import { UpdateBanner } from './UpdateBanner';
import { appVersion, appVersionText, updateBranch, updateRepoUrl, updateUpstream } from './build-info';
import { checkForUpdate } from './update-check';
import { readDismissedVersion, saveDismissedVersion, shouldShowBanner } from './update-view';
import { readSetup, saveSetup, setupStorage, shouldCheckSetup, shouldOfferSetup } from './setup-view';
import { guideHash, guideLabel, isAdminHash, isGuideHash, isTutorialHash, mobileLabel, sectionFromHash, sectionIcons, sectionPaths, sections, type Section } from './nav-view';
import { AdminEntry, AdminScreen } from './AdminScreen';
import { GuideScreen } from './GuideScreen';
import { GuideSettings } from './GuideSettings';
import { Tutorial } from './Tutorial';
import { useTutorial } from './useTutorial';
import { takeConnectReturn } from './connect-return';
import { invalidInvitationText, invitationPeekText, parseTeamHash, teamHash, teamListHash, validTeamText, type TeamRoute } from './team-view';
import { Logo } from './Logo';

const errorMessage = (error: unknown) => error instanceof ApiError ? error.message : '処理に失敗しました。もう一度お試しください。';
/** ログインしていない人が招待リンクを開いたときの、招待の中身。 */
type InviteState = { token: string; peek: InvitationPeek | null; invalid: boolean };

export function App() {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [authConfig, setAuthConfig] = useState<AuthConfig>(restrictedConfig);
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [resetCount, setResetCount] = useState(0);
  const [checking, setChecking] = useState(true);
  const [deleted, setDeleted] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState(0);
  const [mode, setMode] = useState<'login' | 'register' | 'reset'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [signingResult, setSigningResult] = useState('');
  const [section, setSection] = useState<Section>(() => sectionFromHash(window.location.hash));
  const [route, setRoute] = useState<TeamRoute | null>(() => parseTeamHash(window.location.hash));
  const [guideOpen, setGuideOpen] = useState(() => isGuideHash(window.location.hash));
  const [adminOpen, setAdminOpen] = useState(() => isAdminHash(window.location.hash));
  const [tutorialAsked, setTutorialAsked] = useState(() => isTutorialHash(window.location.hash));
  const [offerFailed, setOfferFailed] = useState(false);
  const [connectReturned, setConnectReturned] = useState<string | null>(null);
  const [invite, setInvite] = useState<InviteState | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState(() => readDismissedVersion(setupStorage()));
  const updateCheck = useRef<Promise<string | null> | null>(null);
  const [updatePermission, setUpdatePermission] = useState<{ userId: string; allowed: boolean } | null>(null);
  const userId = user?.id;
  useAndroidPush(userId);
  const loggedIn = user !== null;
  // 持ち主が許可していない人には、新しい版にする帯も、その確認の通信も出さない。
  const trusted = user?.trusted === true;
  const today = useTodayTodos(user?.id);
  const teams = useTeams(user?.id);
  const inviteToken = route?.kind === 'join' ? route.token : null;
  // 招待付きで登録できるのは、招待が今も使えるときだけ。使えなければ今までどおりの登録になる。
  const usableInvite = invite && invite.token === inviteToken && invite.peek ? invite : null;

  useEffect(() => {
    const changed = () => {
      if (!window.location.hash || window.location.hash === '#') {
        const goal = takeConnectReturn(setupStorage(), new Date());
        if (goal) setConnectReturned(goal);
        window.location.replace(goal ? `#/goals/${goal}` : '#/today');
      }
      setSection(sectionFromHash(window.location.hash));
      setRoute(parseTeamHash(window.location.hash));
      setGuideOpen(isGuideHash(window.location.hash));
      setAdminOpen(isAdminHash(window.location.hash));
      setTutorialAsked(isTutorialHash(window.location.hash));
    };
    changed();
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);

  useEffect(() => {
    if (checking) return;
    setSigningResult('');
    let active = true;
    const receive = () => {
      const hash = takeSigningHash(window.location, window.history);
      if (!hash) return;
      if (!userId) { setError('ログインしてから、もう一度パソコン版から送ってください。'); return; }
      setSigningResult('パソコン版から届いた内容を確かめています…');
      const goal = takeConnectReturn(setupStorage(), new Date());
      if (goal) { setConnectReturned(goal); window.location.replace(`#/goals/${goal}`); }
      void submitSigningHash(hash).then((message) => {
        if (!active) return;
        setSigningResult(message);
        window.dispatchEvent(new Event('notice-inbox-changed'));
      }).catch((cause) => { if (active) setSigningResult(errorMessage(cause)); });
    };
    receive();
    window.addEventListener('hashchange', receive);
    return () => { active = false; window.removeEventListener('hashchange', receive); };
  }, [checking, userId]);

  // ログイン前に登録の設定を 1 回だけ読む（読めなければ restricted＝今までの画面）。
  useEffect(() => {
    let active = true;
    void authConfigApi().then((config) => { if (active) setAuthConfig(config); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    void authRequest('me').then((data) => {
      if (active) setUser(data?.user ?? null);
    }).catch((cause: unknown) => {
      if (active && !(cause instanceof ApiError && cause.status === 401)) setError(errorMessage(cause));
    }).finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!loggedIn || !trusted) return;
    let active = true;
    // この App では一度だけ。StrictMode や再ログインでも同じ確認結果を使う。
    updateCheck.current ??= checkForUpdate(updateUpstream, setupStorage(), updateBranch);
    void updateCheck.current.then((latest) => { if (active) setLatestVersion(latest); });
    return () => { active = false; };
  }, [loggedIn, trusted]);

  useEffect(() => {
    setUpdatePermission(null);
    if (!userId || !trusted) return;
    let active = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    // StrictMode の最初の後片付けが済んでから、一度だけ読む。
    void Promise.resolve().then(async () => {
      if (!active) return;
      try {
        const status = await updateApi.status(controller.signal);
        if (active) setUpdatePermission({ userId, allowed: status.can_update === true });
      } catch { /* 読めなければ、これまでどおり GitHub を開く帯にする。 */ }
      finally { clearTimeout(timeout); }
    });
    return () => { active = false; clearTimeout(timeout); controller.abort(); };
  }, [userId, trusted]);

  // ログインしていない人が招待リンクを開いたら、ログイン画面に招待の案内を出す（ログイン不要の peek）。
  useEffect(() => {
    if (checking || user || !inviteToken) return;
    let active = true;
    setInvite({ token: inviteToken, peek: null, invalid: false });
    void invitationApi.peek(inviteToken).then((peek) => { if (active) setInvite({ token: inviteToken, peek, invalid: false }); })
      .catch((cause: unknown) => {
        if (!active) return;
        if (cause instanceof ApiError && cause.status === 404) setInvite({ token: inviteToken, peek: null, invalid: true });
        else { setInvite(null); setError(errorMessage(cause)); }
      });
    return () => { active = false; };
  }, [checking, user, inviteToken]);

  // 「PCとつなぐ」ゴールを、まだ用意していない人にだけ 1 回用意する（サーバーは何度呼ばれても 1 件）。
  // できたら、ゴールの画面を作り直して（key が変わる）新しいゴールが一覧に出るようにする。失敗しても使い続けられる。
  useEffect(() => {
    if (!userId || user?.connect_goal_offered !== false) return;
    let active = true;
    setOfferFailed(false);
    void connectApi.offer().then((result) => {
      if (active) setUser((current) => current && current.id === userId ? { ...current, connect_goal_id: result.goal_id, connect_goal_offered: true } : current);
    }).catch(() => { if (active) setOfferFailed(true); /* 用意は、次に開いたときにもう一度 */ });
    return () => { active = false; };
  }, [userId, user?.connect_goal_offered]);

  // 新しく登録した人には、使い方のチュートリアルを 1 回だけ出す。上の用意でゴールの画面が作り直されるので、そのあとに始める。
  // 招待から参加している途中と、案内を読んでいる間は邪魔しない。
  const joining = route?.kind === 'join';
  const tutorial = useTutorial(user, {
    ready: !!user && (user.connect_goal_offered || offerFailed) && !joining && !guideOpen, requested: tutorialAsked,
    onStep: (tutorial_step) => setUser((current) => current && { ...current, tutorial_step }),
  });

  // 前から登録している人が初めて開いたとき（この端末に「済み・あとで」の記憶が無く、鍵が 1 本も無い）だけ、Claude とつなぐ流れを出す。
  // 新しい人には、同じことをチュートリアルの 4 枚目で案内するので出さない。
  // 鍵の一覧は開いたときに 1 回だけ読む。自動の読み直しはしない。招待から参加している途中は邪魔しない。
  useEffect(() => {
    if (!user || user.tutorial_step !== null || !shouldCheckSetup(readSetup(setupStorage(), user.id), joining)) return;
    let active = true;
    void keyApi.list().then(({ keys }) => {
      if (!active) return;
      if (shouldOfferSetup(keys.length)) setSetupOpen(true);
      else saveSetup(setupStorage(), user.id, 'connected');
    }).catch(() => { /* 読めなかったときは流れを出さず、次に開いたときにもう一度確かめる */ });
    return () => { active = false; };
  }, [user, joining]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || mode === 'reset') return;
    setError('');
    const form = event.currentTarget;
    if (!form.checkValidity()) {
      setError('メールアドレスと10〜200文字のパスワードを入力してください。');
      return;
    }
    const blocked = registerBlockedReason(authConfig, mode, acceptTerms, turnstileToken);
    if (blocked) { setError(blocked); return; }
    const joining = mode === 'register' && usableInvite;
    if (joining && !validTeamText(displayName)) {
      setError('グループでの表示名を、前後の空白を除いて1〜64文字で入力してください。');
      return;
    }
    setBusy(true);
    try {
      const data = await authRequest(mode, buildCredentials(authConfig, mode, joining
        ? { email: email.trim(), password, invite: joining.token, display_name: displayName }
        : { email: email.trim(), password }, turnstileToken));
      await signedIn(data, joining || null);
    } catch (cause) {
      if (mode === 'register' && authConfig.turnstile_site_key) {
        setTurnstileToken('');
        setResetCount((count) => count + 1);
      }
      setError(errorMessage(cause));
    }
    finally { setBusy(false); }
  }

  /** ログイン・登録のあとの流れ（パスワードでもパスキーでも同じ）。joining は招待付きの登録のときだけ。 */
  async function signedIn(data: AuthResponse | null, joining: InviteState | null) {
    setPassword('');
    setDeleted(false);
    if (joining) {
      // 招待付きの登録で入ったグループへ。返事にグループの ID が無いので、入ったばかりの一覧から名前で選ぶ。
      const joined = await teamApi.list().then(({ teams: list }) => list.find((team) => team.name === joining.peek?.team.name) ?? list[0]).catch(() => undefined);
      window.location.replace(joined ? teamHash(joined.id) : teamListHash);
    } else if (!usableInvite && !isTutorialHash(window.location.hash)) {
      setSection('今日のToDo');
      window.location.hash = '/today';
    }
    // 招待のある状態でログインしたときは、住所（#/join/…）のまま参加の画面へ進む。
    setUser(data?.user ?? null);
  }

  async function passkeyLogin() {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const assertion = await getPasskey(await passkeyApi.loginOptions());
      await signedIn(await authRequest('passkey', assertion), null);
    } catch (cause) { setError(passkeyErrorMessage(cause, 'login')); }
    finally { setBusy(false); }
  }

  function signedOut(removed: boolean) {
    // アカウント削除時は通知端末も同じ処理で消え、再度の解除にはログインできない。
    setRequestFocus(null);
    setUser(null);
    setSetupOpen(false);
    setPassword('');
    setMode('login');
    setDeleted(removed);
    if (removed) {
      setEmail('');
      setError('');
    }
  }

  async function logout() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await removeAndroidDevice();
      await authRequest('logout');
      signedOut(false);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  // 案内はログインの確かめを待たずに出す（登録の前に読む人がいるため）。ログインしていれば、下でメニューを残したまま出す。
  if (guideOpen && !user) return <GuideScreen />;

  if (checking) return <main className="loading" role="status"><Logo /><p>ログイン情報を確認しています…</p></main>;

  if (!user) return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="auth-title">
        <Logo />
        <p className="eyebrow">理想に向かう、今日の一歩。</p>
        {mode === 'reset' ? <PasswordReset termsUrl={authConfig.terms_url} onBack={() => setMode('login')}
          onSignedIn={(data) => signedIn(data, null)} /> : <>
          <h1 id="auth-title">{mode === 'login' ? 'ログイン' : 'アカウントを登録'}</h1>
          {deleted && mode === 'login' && <p role="status">アカウントを消しました。</p>}
          <p className="auth-description">{mode === 'login' ? 'あなたのゴールへ。' : 'メールアドレスとパスワードで始めましょう。'}</p>
          {inviteToken && invite?.token === inviteToken && <div className="invite-notice" role="status">
            {invite.peek ? <><p>{invitationPeekText(invite.peek)}</p><p className="muted">{mode === 'login' ? 'ログインすると、参加の画面へ進みます。はじめての方は下の「登録する」から。' : '登録すると、そのままこのグループに入ります。'}</p></>
              : invite.invalid ? <p>{invalidInvitationText}</p> : <p className="muted">招待を確かめています…</p>}
          </div>}
          <form onSubmit={submit} noValidate aria-busy={busy}>
            <label htmlFor="email">メールアドレス</label>
            <input id="email" name="email" type="email" inputMode="email" autoComplete="email"
              placeholder="you@example.com" required maxLength={254} value={email}
              onChange={(event) => setEmail(event.target.value)} disabled={busy} />
            <label htmlFor="password">パスワード</label>
            <input id="password" name="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              minLength={10} maxLength={200} required value={password} aria-describedby="password-hint"
              onChange={(event) => setPassword(event.target.value)} disabled={busy} />
            <p className="field-hint" id="password-hint">10〜200文字で入力してください。</p>
            {mode === 'register' && usableInvite && <>
              <label htmlFor="invite-display-name">グループでの表示名</label>
              <input id="invite-display-name" name="display_name" autoComplete="nickname" required value={displayName}
                aria-describedby="invite-display-name-hint" onChange={(event) => setDisplayName(event.target.value)} disabled={busy} />
              <p className="field-hint" id="invite-display-name-hint">1〜64文字。グループのメンバーに見えます。</p>
            </>}
            {needsTermsConsent(authConfig, mode) && <div className="terms-consent">
              <input id="accept-terms" name="accept_terms" type="checkbox" required checked={acceptTerms} aria-describedby="usage-review-hint"
                onChange={(event) => setAcceptTerms(event.target.checked)} disabled={busy} />
              <label htmlFor="accept-terms"><a href={authConfig.terms_url} target="_blank" rel="noopener noreferrer">利用規約とプライバシーの案内</a>に同意する</label>
            </div>}
            {needsTermsConsent(authConfig, mode) && <p className="field-hint" id="usage-review-hint">{usageReviewText}</p>}
            {needsTermsConsent(authConfig, mode) && authConfig.turnstile_site_key &&
              <TurnstileBox siteKey={authConfig.turnstile_site_key} onToken={setTurnstileToken} resetCount={resetCount} />}
            {error && <p className="error-message" role="alert">{error}</p>}
            <button className="primary-button" type="submit" disabled={busy}>
              {busy ? '処理しています…' : mode === 'login' ? 'ログイン' : '登録してはじめる'}
            </button>
          </form>
          {mode === 'login' && !inviteToken && passkeySupported() && <button className="goal-button passkey-login" type="button"
            disabled={busy} onClick={() => void passkeyLogin()}>パスキーでログイン</button>}
          {mode === 'login' && <button className="switch-button" type="button" disabled={busy}
            onClick={() => { setMode('reset'); setError(''); setPassword(''); }}>パスワードを忘れた方</button>}
          <button className="switch-button" type="button" disabled={busy} onClick={() => {
            setMode(mode === 'login' ? 'register' : 'login'); setError(''); setPassword('');
            setAcceptTerms(false);
          }}>{mode === 'login' ? 'はじめての方は登録する' : '登録済みの方はログイン'}</button>
        </>}
        {/* 別のタブ（パソコン版ではいつものブラウザ）で開き、手を動かしながら読めるようにする。 */}
        <a className="guide-link" href={guideHash} target="_blank" rel="noopener noreferrer">はじめての方へ：使い方の案内</a>
      </section>
      {!isDesktopApp() && <DesktopDownload variant="card" id="login-download" />}
      {authConfig.signup === 'open' && <p className="auth-footer terms-link"><a href={authConfig.terms_url} target="_blank" rel="noopener noreferrer">利用規約・プライバシー</a></p>}
      <p className="auth-footer">Yuirelay · あなたのためのワークスペース</p>
    </main>
  );

  return (
    <div className="workspace">
      <a className="skip-link" href="#main" onClick={(event) => { event.preventDefault(); document.getElementById('main')?.focus(); }}>本文へ移動</a>
      <aside className="sidebar" aria-label="ワークスペース">
        <Logo />
        <p className="sidebar-caption">マイワークスペース</p>
        <nav aria-label="メインメニュー">
          {sections.map((item) => <button key={item} type="button"
            className={`nav-button ${section === item && !guideOpen ? 'active' : ''}`} aria-current={section === item && !guideOpen ? 'page' : undefined}
            onClick={() => { setSection(item); window.location.hash = sectionPaths[item]; }}>
            <span className="nav-icon" aria-hidden="true">{sectionIcons[item]}</span>
            <span className="nav-label-desktop">{item}</span>
            <span className="nav-label-mobile">{mobileLabel(item)}</span>
            {item === '今日のToDo' && !today.loading && !today.error && <span className="nav-count" aria-label={`未完了 ${today.todos.filter((row) => !row.completed_at).length}件`}>{today.todos.filter((row) => !row.completed_at).length}</span>}
          </button>)}
        </nav>
        {/* 同じ窓で開く（パソコン版の窓の中でも読める）。スマホの下のタブは 5 つで幅がいっぱいなので、画面の上に出す。 */}
        <a className={`nav-button guide-nav ${guideOpen ? 'active' : ''}`} href={guideHash} aria-current={guideOpen ? 'page' : undefined}>
          <span className="nav-icon" aria-hidden="true">?</span>{guideLabel}</a>
        {!isDesktopApp() && <DesktopDownload variant="sidebar" id="desktop-download" />}
        <div className="account">
          <span className="account-label">ログイン中</span>
          <span className="account-email">{user.email}</span>
          <button type="button" className="logout-button" onClick={logout} disabled={busy}>{busy ? '処理しています…' : 'ログアウト'}</button>
          <small className="app-version">{appVersionText}</small>
        </div>
      </aside>
      <TermsNotice key={'terms-' + user.id} termsUrl={authConfig.terms_url}>
        {guideOpen ? null : tutorial.tour ? <Tutorial tour={tutorial.tour} onNext={tutorial.next} onBack={tutorial.back} onSkip={tutorial.skip}
          onEnd={tutorial.end} onOpenPlace={tutorial.openPlace} /> : setupOpen && <SetupDialog
          onConnected={() => saveSetup(setupStorage(), user.id, 'connected')}
          onLater={() => { saveSetup(setupStorage(), user.id, 'later'); setSetupOpen(false); }}
          onClose={() => setSetupOpen(false)}
          connectGoalId={user.connect_goal_id}
          onOpenConnect={() => {
            // 「あとで」と同じ記憶にする。ゴールでつながれば鍵ができるので、次からはこの窓は出ない。
            saveSetup(setupStorage(), user.id, 'later'); setSetupOpen(false);
            if (user.connect_goal_id) window.location.hash = `/goals/${user.connect_goal_id}`;
          }} />}
      </TermsNotice>
      <main className={`main-content ${guideOpen ? '' : section === 'ゴール' || (section === 'グループ' && route?.kind === 'team') ? 'goals-main' : ''}`} id="main" tabIndex={-1}>
        {/* 自分の依頼や知らせにはグループの物もあるので、管理者の画面には並べない。 */}
        {guideOpen ? <GuideScreen inside /> : section === '設定' && adminOpen ? <AdminScreen key={user.id} /> : <>
        {signingResult && <div className="notice-inbox" role="status">{signingResult}{' '}
          <button className="goal-button" onClick={() => setSigningResult('')}>閉じる</button></div>}
        {tutorial.notice && <div className="notice-inbox" role="status">{tutorial.notice}{' '}
          <button className="goal-button" onClick={tutorial.closeNotice}>閉じる</button></div>}
        {/* 隣どうしの目印（key）は必ず別にする。同じだと、画面を移るたびに古い枠が残って増える。 */}
        <RequestLanes key={'lanes-' + user.id} section={section} />
        <NoticeInbox key={'inbox-' + user.id} />
        {trusted && latestVersion && shouldShowBanner(appVersion, latestVersion, dismissedVersion) && <UpdateBanner
          key={'update-' + user.id} canUpdate={updatePermission?.userId === user.id && updatePermission.allowed}
          current={appVersion} latest={latestVersion} upstream={updateUpstream} branch={updateBranch} repoUrl={updateRepoUrl}
          onLater={() => { saveDismissedVersion(setupStorage(), latestVersion); setDismissedVersion(latestVersion); }} />}
        {section === '設定' && <header className="page-header"><p className="eyebrow">マイワークスペース</p><h1>{section}</h1></header>}
        {error && <p className="error-message" role="alert">{error}</p>}
        {section === '今日のToDo' ? <TodayScreen today={today} teams={teams.teams} /> : section === 'ゴール' ? <GoalScreen key={user.connect_goal_id ?? 'none'} user={user} today={today} teams={teams.teams}
          connectReturned={connectReturned !== null && connectReturned === user.connect_goal_id} onTutorial={(event) => { if (event.kind === 'connect') setConnectReturned(null); tutorial.report(event); }} />
          : section === 'グループ' ? (route?.kind === 'team' ? <TeamGoalScreen key={route.teamId} user={user} teamId={route.teamId} goalId={route.goalId} teams={teams} today={today} />
            : route?.kind === 'chat' ? <TeamChatScreen key={route.teamId} user={user} teamId={route.teamId} teams={teams} />
            : route?.kind === 'minutes' ? <TeamMinutesScreen key={route.teamId} userId={user.id} teamId={route.teamId} minutesId={route.minutesId} teams={teams} />
            : route?.kind === 'settings' ? <TeamSettingsScreen key={route.teamId} user={user} teamId={route.teamId} teams={teams} />
              : route?.kind === 'join' ? <JoinScreen key={route.token} token={route.token} teams={teams} />
                : <TeamListScreen teams={teams} />)
          : section === 'AI の口' ? <AiScreen onConnectGoal={(id) => setUser((current) => current ? { ...current, connect_goal_id: id, connect_goal_offered: true } : current)} />
          : section === '設定' ? <>
            <GuideSettings onReplay={tutorial.replay} />
            <ThemeSettings /><PasskeySettings />
            <PasswordSettings email={user.email} onChanged={() => setRecoveryKey((key) => key + 1)} />
            <RecoveryCodeSettings key={recoveryKey} onCreated={() => tutorial.report({ kind: 'recovery' })} />
            <SigningSettings /><NotificationSettings />
            <AdminEntry />
            <AccountDeletion onDeleted={() => signedOut(true)} />
          </> : <section className="empty-state" aria-labelledby="preparing-title">
          <span className="empty-mark" aria-hidden="true">X</span>
          <p className="status-label">準備中</p>
          <h2 id="preparing-title">{section}を、ここから。</h2>
          <p>この機能は準備中です。<br />あなたの理想に向かう場所を、少しずつ整えています。</p>
        </section>}
        </>}
      </main>
    </div>
  );
}
