import { useEffect, useState } from 'react';
import './App.css';
import { newTask } from './db/schema.js';
import { useDevice } from './db/useDevice.js';
import { DevicePanel } from './DevicePanel.js';
import { detectLocale, messages, persistLocale, type Locale } from './i18n.js';
import { ServerPanel } from './ServerPanel.js';
import { seedServer } from './sync/demoServer.js';
import { useStory } from './useStory.js';

const REPO = 'https://github.com/profyt/jubilant-journey';

const CODE = `const db = await createDatabase({
  schema,
  dbName: 'my-app',
  remote: {
    pushUrl: '/api/sync/push',
    pullUrl: '/api/sync/pull',
    eventsUrl: '/api/sync/events', // changes from other devices, right away
  },
  // Both sides changed one task: keep the later edit of each field.
  resolveConflict: ({ local, remote }) => {
    const merged = { ...remote };
    for (const field of ['title', 'done']) {
      const editedAt = \`\${field}At\`;
      if (Number(local[editedAt]) > Number(remote[editedAt])) {
        merged[field] = local[field];
        merged[editedAt] = local[editedAt];
      }
    }
    return merged;
  },
});

await db.put('tasks', task); // saved at once, sent when there is a network`;

function seedTasks(titles: string[]) {
  const now = Date.now();
  return titles.map((title, i) => newTask(title, now + i));
}

export function App() {
  const [locale, setLocale] = useState<Locale>(() => detectLocale());
  const t = messages[locale];
  // Runs before the devices connect.
  useState(() => seedServer(seedTasks(t.seeds), true));
  const phone = useDevice('phone');
  const laptop = useDevice('laptop');
  const { step, playing, ready, play } = useStory(phone, laptop, t);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    persistLocale(locale);
    document.documentElement.lang = locale;
    document.title = t.pageTitle;
    const meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute('content', t.metaDescription);
  }, [locale, t]);

  async function reset() {
    setResetting(true);
    try {
      await phone.actions?.clear();
      await laptop.actions?.clear();
      seedServer(seedTasks(t.seeds));
    } finally {
      setResetting(false);
    }
  }

  const base = import.meta.env.BASE_URL;
  // On Pages, docs live under /docs/ next to this demo; locally base is `/`.
  const siteRoot =
    base === '/' || base === './'
      ? 'https://profyt.github.io/jubilant-journey/'
      : base;
  const docsHome = `${siteRoot}docs/${locale === 'ru' ? 'ru/' : ''}`;
  const docsExamples = `${docsHome}examples/typescript`;
  const starterHome = `${siteRoot}starter/`;

  const error = phone.error ?? laptop.error;
  if (error) {
    return (
      <div className="shell">
        <div className="boot-error">
          <p className="boot-error__title">{t.bootTitle}</p>
          <p>{error}</p>
          <p className="boot-error__hint">
            {t.bootHint} <code>npm run build</code>.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="shell">
      <div className="atmosphere" aria-hidden="true">
        <div className="atmosphere__mesh" />
        <div className="atmosphere__orbit atmosphere__orbit--a" />
        <div className="atmosphere__orbit atmosphere__orbit--b" />
      </div>

      <nav className="site-nav" aria-label={t.navAria}>
        <a className="site-nav__brand" href={docsHome}>
          worker-sync-db
        </a>
        <div className="site-nav__links">
          <a href={docsHome}>{t.navDocs}</a>
          <a href={docsExamples}>{t.navExamples}</a>
          <a href={import.meta.env.BASE_URL} aria-current="page">
            {t.navDemo}
          </a>
          <a href={starterHome}>{t.navStarter}</a>
          <a
            href="https://github.com/profyt/jubilant-journey"
            target="_blank"
            rel="noreferrer"
          >
            GitHub
          </a>
          <div
            className="site-nav__lang"
            role="group"
            aria-label={t.langSwitcherAria}
          >
            <button
              type="button"
              className={locale === 'en' ? 'is-active' : ''}
              aria-pressed={locale === 'en'}
              onClick={() => setLocale('en')}
            >
              EN
            </button>
            <button
              type="button"
              className={locale === 'ru' ? 'is-active' : ''}
              aria-pressed={locale === 'ru'}
              onClick={() => setLocale('ru')}
            >
              RU
            </button>
          </div>
        </div>
      </nav>

      <main>
        <header className="intro">
          <h1>{t.headline}</h1>
          <p>{t.lede}</p>
          <div className="intro__actions">
            <button
              type="button"
              className="btn"
              disabled={!ready || playing || resetting}
              onClick={() => void play()}
            >
              {playing ? t.playing : t.play}
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={!ready || playing || resetting}
              onClick={() => void reset()}
            >
              {t.reset}
            </button>
            <a className="btn btn--ghost" href={docsHome}>
              {t.docs}
            </a>
          </div>
        </header>

        <div className="story" aria-live="polite">
          {step !== null && <p key={step}>{t.story[step]}</p>}
        </div>

        <div className="stage">
          <DevicePanel device={phone} t={t} />
          <ServerPanel t={t} locale={locale} />
          <DevicePanel device={laptop} t={t} />
        </div>
        <p className="tabs-hint">{t.tabsHint}</p>

        <section className="code">
          <h2>{t.codeTitle}</h2>
          <p>{t.codeLede}</p>
          <pre tabIndex={0}>
            <code>{CODE}</code>
          </pre>
          <a href={`${docsHome}guide/recipes`}>{t.codeMore}</a>
          <a href={`${REPO}/tree/main/examples/vite-react-todos`}>{t.codeSource}</a>
        </section>
      </main>

      <footer className="footer">
        {t.footer} <code>worker-sync-db</code>
      </footer>
    </div>
  );
}
