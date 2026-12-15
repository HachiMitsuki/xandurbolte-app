// 組み立て時の定数を読むのはここだけ。Vite を通さないテストでも読み込める。
export const appVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
export const appCommit = typeof __APP_COMMIT__ === 'string' ? __APP_COMMIT__ : '';
export const updateUpstream = typeof __UPDATE_UPSTREAM__ === 'string' ? __UPDATE_UPSTREAM__ : 'HachiMitsuki/xandurbolte-app';
export const updateBranch = typeof __UPDATE_BRANCH__ === 'string' && __UPDATE_BRANCH__ ? __UPDATE_BRANCH__ : 'release';
export const updateRepoUrl = typeof __UPDATE_REPO_URL__ === 'string' ? __UPDATE_REPO_URL__ : '';
export const appVersionText = `版 ${appVersion}${appCommit ? `（${appCommit}）` : ''}`;
