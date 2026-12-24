// public/legal.html の「改定」の日付と同じにする。この日の日本時間 0 時から有効。
export const termsVersion = '2027-01-15';
export const termsInEffect = (now: Date) => now.getTime() >= Date.parse(termsVersion + 'T00:00:00+09:00');
const [year, month, day] = termsVersion.split('-').map(Number);
export const termsDateText = `${year}年${month}月${day}日`;

/** 持ち主が決めた文（2026-12-24）。規約・登録画面・知らせの窓・GUIDE.md で同じ文を使う。 */
export const usageReviewText = '安心してお使いいただくため、不正利用の防止、不具合の調査、サービスの改善を目的に、運営者がゴールや依頼などの利用内容を確認し、参考にすることがあります。広告、販売、AIの学習には使いません。';
