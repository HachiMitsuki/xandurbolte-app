import { useEffect, useState } from 'react';
import { chooseTheme, initialTheme, THEME_CHOICES, watchTheme } from './theme';

export function ThemeSettings() {
  const [{ pref, theme }, setTheme] = useState(initialTheme);
  useEffect(() => watchTheme(window, setTheme), []);

  return <section className="notification-settings theme-settings">
    <div className="section-heading"><h2>画面の色</h2></div>
    <fieldset>
      <legend className="visually-hidden">画面の色</legend>
      <div className="theme-choices">
        {THEME_CHOICES.map(({ value, label, description }) => (
          <label className="theme-choice" key={value}>
            <input type="radio" name="theme" value={value} checked={pref === value}
              onChange={() => chooseTheme(window, value)} />
            <span className={`theme-swatch theme-swatch-${value}`} aria-hidden="true" />
            <span>{label}<small>{description}</small></span>
          </label>
        ))}
      </div>
      {pref === 'system' && <p className="field-hint" role="status">いまは{theme === 'dark' ? '黒' : '白'}です</p>}
    </fieldset>
    <p className="field-hint">この端末（このブラウザ）だけに覚えます。</p>
  </section>;
}
