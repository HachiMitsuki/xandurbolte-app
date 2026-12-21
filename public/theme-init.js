// React の起動前に、theme.ts と同じ決まりで最初の色を選ぶ。
try {
  const pref = window.localStorage.getItem('xandurbolte.theme');
  const dark = pref === 'dark' || (pref === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
} catch {
  // 保存先を読めなければ CSS の初期値（白）を使う。
}
