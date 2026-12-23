import { useSyncExternalStore } from 'react';
import type { Locale, Messages } from './i18n.js';
import { readServer, subscribeToServer } from './sync/demoServer.js';

export function ServerPanel({ t, locale }: { t: Messages; locale: Locale }) {
  const { changes, log } = useSyncExternalStore(subscribeToServer, readServer);
  const count = Object.values(changes).filter(
    ({ change }) => change.kind === 'put',
  ).length;
  const last = log[0];

  return (
    <section className="server" aria-label={t.server}>
      {(['phone', 'laptop'] as const).map((device) => (
        <span key={device} className={`wire wire--${device}`} aria-hidden="true">
          {last?.device === device && (
            <span key={last.id} className={`wire__packet wire__packet--${last.kind}`} />
          )}
        </span>
      ))}
      <h2>{t.server}</h2>
      <p className="server__count">{t.stored(count)}</p>
      <ol className="server__log">
        {log.map((entry) => (
          <li key={entry.id}>
            <span>
              {entry.kind === 'push'
                ? t.logPush(t.devices[entry.device], entry.count)
                : t.logPull(t.devices[entry.device], entry.count)}
            </span>
            <time dateTime={new Date(entry.at).toISOString()}>
              {new Date(entry.at).toLocaleTimeString(locale === 'ru' ? 'ru-RU' : 'en-US')}
            </time>
          </li>
        ))}
      </ol>
      <p className="server__note">{t.serverNote}</p>
    </section>
  );
}
